// `type_shell` on a real `Session` and a fake clock: the order and timing of the
// steps, how the last wait ends, and everything that stops a sequence.
import { getEventListeners } from 'node:events';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Session } from '../lib/session.js';
import { QUIET_RUNNING_MS, QUIET_SETTLED_MS, STEP_BUSY_MS, STEP_QUIET_MS } from '../lib/shellType.js';
import { VIEWS } from '../lib/toolViews.js';
import { createTools } from '../lib/tools.js';
import { StubSocket, fakeClock, quietLog, turns } from './helpers.mjs';

const MARK = (body) => `\x1b]7717;42;${body}\x07`;
const PROMPT = (status = 0, more = 0) => `${MARK(`P;${status};${more}`)}$ `;
const step = (text, more = {}) => ({ text, ...more });

function setup({ reportsCommands = true } = {}) {
  const upstream = new StubSocket();
  const clock = fakeClock();
  const session = new Session({ id: '0b7c1f5e', ordinal: 1, project: 'alpha', worktree: null, upstream, cols: 40, rows: 10, log: quietLog, openedBy: 'agent', name: 'x', reportsCommands, now: clock.now });
  let listeners = 0;
  const onChange = session.onChange.bind(session);
  session.onChange = (fn) => { const off = onChange(fn); listeners++; return () => { listeners--; off(); }; };
  const page = new StubSocket();
  session.attach(page, { repliesByBackend: true });
  const shells = new Map([[session.id, session]]);
  const tools = createTools({ manager: { get: (id) => shells.get(id) }, callers: async () => ({ conductor: true, planMode: false }), clock });
  const s = {
    session, clock, page, shells, upstream,
    turns: () => turns(session),
    listeners: () => listeners,
    print: (text) => upstream.emit('message', Buffer.from(text), true),
    user: (text) => page.emit('message', Buffer.from(text), true),
    end: (code = 0) => upstream.emit('message', Buffer.from(JSON.stringify({ type: 'exit', code, signal: null })), false),
    // What was written to the shell, one entry per write.
    writes: () => upstream.sent.filter((m) => m.binary).map((m) => m.data.toString('utf8')),
    call: (tool, args, opts) => tools.call(tool, { shell: session.id, ...args }, 'main', opts),
    // Starts a call and lets it get as far as it can without time passing.
    async type(args, opts) {
      const w = { settled: false, result: null, error: null };
      w.done = s.call('type_shell', args, opts).then((r) => { w.result = r; }, (e) => { w.error = e; }).finally(() => { w.settled = true; });
      await turns(session);
      return w;
    },
    async pass(ms) {
      clock.advance(ms);
      await turns(session);
    },
  };
  return s;
}
// The same at a first prompt, with a line typed long after it.
async function ready(o) {
  const s = setup(o);
  s.print(PROMPT());
  await s.pass(10_000);
  return s;
}
const typedOf = ({ sent, unsent, reason }) => [sent, unsent, reason];

test('text and keys arrive in the order of the steps, one write per step', async () => {
  const s = await ready();
  const w = await s.type({ steps: [step('vim f\n'), { keys: ['Escape'] }, step('OAbove', { keys: ['Escape', 'Up'] }), step('a\tb')] });
  for (let i = 0; i < 3; i++) await s.pass(STEP_QUIET_MS);
  await s.pass(QUIET_SETTLED_MS);
  assert.deepEqual(typedOf(w.result), [4, 0, 'quiet']);
  assert.deepEqual(s.writes(), ['vim f\r', '\x1b', 'OAbove\x1b\x1b[A', 'a\tb']);
});

test('arrow keys follow the mode the program is in when their step is sent', async () => {
  const s = await ready();
  await s.type({ steps: [{ keys: ['Up'] }, { keys: ['Up'] }] });
  s.print('\x1b[?1h');
  await s.pass(STEP_QUIET_MS);
  assert.deepEqual(s.writes(), ['\x1b[A', '\x1bOA']);
});

// Invariant: silence counts from the later of the send and the last output, and the step before names its length.
test('a step is not sent before the silence, by default or of the quietMs of the step before', async () => {
  const s = await ready();
  await s.type({ steps: [step('a'), step('b', { quietMs: 700 }), step('c')] });
  await s.pass(100);
  s.print('a');
  await s.pass(STEP_QUIET_MS - 1);
  assert.deepEqual(s.writes(), ['a']);
  await s.pass(1);
  assert.deepEqual(s.writes(), ['a', 'b']);
  await s.pass(699);
  assert.deepEqual(s.writes(), ['a', 'b']);
  await s.pass(1);
  assert.deepEqual(s.writes(), ['a', 'b', 'c']);
});

test('a shell that never falls silent still gets every step', async () => {
  const s = await ready();
  const w = await s.type({ steps: [step('a'), step('b'), step('c')], timeoutMs: 20_000 });
  const sentAt = [];
  for (let t = 50; t <= 2 * (STEP_QUIET_MS + STEP_BUSY_MS); t += 50) {
    s.print('.');
    await s.pass(50);
    if (s.writes().length > sentAt.length + 1) sentAt.push(t);
  }
  assert.deepEqual(sentAt, [STEP_QUIET_MS + STEP_BUSY_MS, 2 * (STEP_QUIET_MS + STEP_BUSY_MS)]);
  await s.pass(QUIET_SETTLED_MS);
  assert.deepEqual(typedOf(w.result), [3, 0, 'quiet']);
});

// How long the shell must be silent for the call to end, once `print` has come.
async function settlesAfter(args, print) {
  const s = await ready();
  const w = await s.type(args);
  s.print(print);
  await s.turns();
  for (let ms = 0; ; ms += 100) {
    if (w.settled) return [ms, w.result.reason, w.result.running];
    await s.pass(100);
  }
}
test('silence settles sooner when no command runs, or one that has drawn a screen', async () => {
  assert.deepEqual(await settlesAfter({ text: 'ls' }, 'ls'), [QUIET_SETTLED_MS, 'quiet', false], 'no Enter');
  assert.deepEqual(await settlesAfter({ text: 'x\n' }, `${MARK('C')}out`), [QUIET_RUNNING_MS, 'quiet', true], 'a running command');
  assert.deepEqual(await settlesAfter({ text: 'x\n' }, `${MARK('C')}\x1b[H\x1b[Jtop`), [QUIET_SETTLED_MS, 'quiet', true], 'one that moved the cursor to draw');
  assert.deepEqual(await settlesAfter({ text: 'x\n' }, `${MARK('C')}\x1b[?1049hvim`), [QUIET_SETTLED_MS, 'quiet', false], 'a full-screen one');
  assert.deepEqual(await settlesAfter({ text: 'x\n', quietMs: 300 }, `${MARK('C')}out`), [300, 'quiet', true], 'quietMs replaces both');
  assert.deepEqual(await settlesAfter({ text: 'x\n' }, `${MARK('C')}out\r\n${PROMPT(4)}`), [0, 'command', false], 'a finished command ends it at once');
});

test('input to a running program does not end the call as untracked, and settles as without a command', async () => {
  const s = await ready();
  s.session.type(Buffer.from('prog\r'));
  s.print(MARK('C'));
  const w = await s.type({ text: 'answer\n' });
  await s.pass(QUIET_SETTLED_MS - 1);
  assert.equal(w.settled, false);
  await s.pass(1);
  assert.deepEqual([w.result.reason, w.result.untracked, w.result.running], ['quiet', 'program-running', false]);
});

test('the time limit covers the whole call, between the steps and after them', async () => {
  const s = await ready();
  const w = await s.type({ steps: [step('a', { quietMs: 400 }), step('b', { quietMs: 5000 }), step('c')], timeoutMs: 1000 });
  await s.pass(400);
  await s.pass(599);
  assert.equal(w.settled, false);
  await s.pass(1);
  assert.deepEqual([typedOf(w.result), s.writes()], [[2, 1, 'timeout'], ['a', 'b']]);

  const last = await s.type({ steps: [step('a'), step('b', { quietMs: 5000 })], timeoutMs: 1000 });
  await s.pass(STEP_QUIET_MS);
  await s.pass(1000 - STEP_QUIET_MS);
  assert.deepEqual(typedOf(last.result), [2, 0, 'timeout']);
});

const THREE = { steps: [step('one'), step('two\n'), step('SECRET')] };
// The call with one step typed, then `event`, then all the time it could want.
async function interrupted(event, args = THREE) {
  const s = await ready();
  const w = await s.type(args);
  assert.equal(s.writes().length, 1);
  await event(s);
  await s.turns();
  const atOnce = w.settled;
  await s.pass(60_000);
  await w.done;
  return { ...s, w, atOnce, left: [s.clock.pending(), s.listeners()] };
}

// Invariant: after the user, another agent or a revoked access came between, not one byte more is typed.
test('whatever comes between the steps stops the rest at once, and the result says what', async () => {
  for (const [what, reason, event] of [
    ['the shell ends', 'exit', (s) => s.end(3)],
    ['the shell is closed', 'exit', (s) => { s.shells.clear(); s.session.kill(); }],
    ['access is lowered to read', 'access', (s) => s.session.setAccess('read')],
    ['the user types a character', 'user-typed', (s) => s.user('x')],
    ['the user presses Enter', 'user-typed', (s) => s.user('\r')],
    ['the user presses Ctrl+C', 'user-typed', (s) => s.user('\x03')],
    ['the user presses a key that leaves the line as it is', 'user-typed', (s) => s.user('\x04')],
    ['the user types and takes it back', 'user-typed', (s) => { s.user('x'); s.user('\x7f'); }],
    ['another agent types', 'other-input', (s) => { s.session.type(Buffer.from('other')); }],
    ['the shell ends after the user typed', 'exit', (s) => { s.user('x'); s.end(); }],
    ['access is lowered after the user typed', 'access', (s) => { s.user('x'); s.session.setAccess('read'); }],
    ['the user types after another agent did', 'user-typed', (s) => { s.session.type(Buffer.from('other')); s.user('x'); }],
  ]) {
    const r = await interrupted(event);
    assert.deepEqual(typedOf(r.w.result), [1, 2, reason], what);
    assert.equal(r.atOnce, true, what);
    assert.doesNotMatch(r.writes().join('|'), /two|SECRET/, what);
    assert.deepEqual(r.left, [0, 0], what);
    const text = VIEWS.type_shell(r.w.result);
    assert.match(text, /^Typed 1 of 3 steps, then stopped: /, what);
    assert.doesNotMatch(text, /undefined|SECRET/, what);
  }
});

test('what the terminal sends by itself is not a key press and stops nothing', async () => {
  const s = await ready();
  const w = await s.type({ steps: [step('one'), step('two')] });
  for (const report of ['\x1b[I', '\x1b[<0;10;5M', '\x1b[24;80R']) s.user(report);
  await s.pass(STEP_QUIET_MS);
  await s.pass(QUIET_SETTLED_MS);
  assert.deepEqual(typedOf(w.result), [2, 0, 'quiet']);
});

// Invariant: a private shell gives nothing but the refusal, whenever it became private.
test('made private between the steps or in the last wait, the call is refused, says how much was typed, and types no more', async () => {
  const secret = (s) => { s.print('PRIVATE-TEXT'); s.session.setAccess('private'); };
  const between = await interrupted(secret);
  assert.equal(between.w.result, null);
  assert.equal(between.atOnce, true);
  assert.deepEqual(between.writes(), ['one']);
  const last = await interrupted(secret, { text: 'one' });
  for (const [r, count] of [[between, '1 of 3 steps'], [last, '1 of 1 steps']]) {
    assert.equal(r.w.error.code, 'SHELL_PRIVATE');
    assert.ok(r.w.error.error.includes(count), r.w.error.error);
    assert.doesNotMatch(JSON.stringify([r.w.error.error, r.w.error.details]), /PRIVATE-TEXT|SECRET/);
    assert.deepEqual(r.left, [0, 0]);
  }
  const ended = await interrupted((s) => { s.session.setAccess('private'); s.end(); });
  assert.equal(ended.w.error.code, 'SHELL_PRIVATE', 'private wins over everything else');
});

const retake = (level) => (s) => { s.session.setAccess(level); s.session.setAccess('type'); };

// Invariant: access lowered once during a call ends the typing for good, however soon it is given back and wherever the call stands.
test('access lowered and raised again stops the sequence like access that stays lowered', async () => {
  for (const [level, check] of [
    ['read', (r) => assert.deepEqual(typedOf(r.result), [1, 2, 'access'])],
    ['private', (r) => { assert.equal(r.result, null); assert.equal(r.error.code, 'SHELL_PRIVATE'); assert.ok(r.error.error.includes('1 of 3 steps')); }],
  ]) {
    const inWait = await interrupted((s) => { s.print('PRIVATE-TEXT'); retake(level)(s); });
    check(inWait.w);
    assert.equal(inWait.atOnce, true);
    assert.deepEqual([inWait.writes(), inWait.left], [['one'], [0, 0]]);

    const inFlush = await ready();
    const w = await inFlush.type(THREE);
    inFlush.clock.advance(STEP_QUIET_MS);
    await Promise.resolve();
    retake(level)(inFlush);
    await inFlush.pass(60_000);
    check(w);
    assert.deepEqual(inFlush.writes(), ['one']);
  }
});

test('access lowered and raised while the mirror catches up before the first step refuses the call, with nothing typed', async () => {
  for (const [level, code] of [['read', 'SHELL_READ_ONLY'], ['private', 'SHELL_PRIVATE']]) {
    const s = await ready();
    // Access changes as the call begins to wait for the mirror.
    const flush = s.session.flush.bind(s.session);
    s.session.flush = (look) => { s.session.flush = flush; retake(level)(s); return flush(look); };
    await assert.rejects(s.call('type_shell', THREE), (e) => e.code === code);
    await s.pass(60_000);
    assert.deepEqual(s.writes(), []);
    await s.type({ text: 'x' });
    assert.deepEqual(s.writes(), ['x'], 'a new call goes by the level it finds');
  }
});

test('made private and shared again while a read waits for the mirror, the read gives the refusal and no text', async () => {
  for (const args of [{}, { lines: 5 }, { since: 0 }]) {
    const s = await ready();
    s.print('PRIVATE-TEXT');
    const call = s.call('read_shell', args).then((r) => ({ r }), (e) => ({ e }));
    await Promise.resolve();
    retake('private')(s);
    await s.turns();
    const { r, e } = await call;
    assert.deepEqual([r, e?.code], [undefined, 'SHELL_PRIVATE'], JSON.stringify(args));
    assert.doesNotMatch(e.error, /PRIVATE-TEXT/);
  }
});

test('made private and shared again after the last step, typing and waiting still end with the refusal', async () => {
  for (const flushing of [false, true]) {
    for (const [tool, args] of [['type_shell', { text: 'one', quietMs: 200 }], ['wait_shell', { quietMs: 200 }]]) {
      const s = await ready();
      const call = s.call(tool, args).then((r) => ({ r }), (e) => ({ e }));
      await s.turns();
      if (flushing) {
        s.clock.advance(200);
        await Promise.resolve();
      }
      s.print('PRIVATE-TEXT');
      retake('private')(s);
      await s.pass(60_000);
      const { e } = await call;
      assert.equal(e?.code, 'SHELL_PRIVATE', `${tool}, flushing: ${flushing}`);
      assert.doesNotMatch(e.error, /PRIVATE-TEXT/);
    }
  }
});

// The mirror parses in its own time, so the user can act between a wait's end and what follows it.
test('what happens while the mirror catches up counts: before a send, and before the result', async () => {
  for (const [event, check] of [
    [(s) => s.user('\x03'), (w) => assert.deepEqual(typedOf(w.result), [1, 1, 'user-typed'])],
    [(s) => s.session.setAccess('private'), (w) => assert.equal(w.error?.code, 'SHELL_PRIVATE')],
  ]) {
    const s = await ready();
    const w = await s.type({ steps: [step('one'), step('two')] });
    s.clock.advance(STEP_QUIET_MS);
    event(s);
    await s.turns();
    await s.pass(60_000);
    check(w);
    assert.deepEqual(s.writes().filter((b) => b === 'two'), []);
  }
  const s = await ready();
  const w = await s.type({ text: 'one' });
  s.clock.advance(QUIET_SETTLED_MS);
  s.session.setAccess('private');
  await s.turns();
  assert.deepEqual([w.result, w.error?.code], [null, 'SHELL_PRIVATE']);
});

test('output that comes while the mirror catches up starts the silence before the next step again', async () => {
  const s = await ready();
  await s.type({ steps: [step('one'), step('two')] });
  s.clock.advance(STEP_QUIET_MS);
  s.print('late');
  await s.turns();
  assert.deepEqual(s.writes(), ['one']);
  await s.pass(STEP_QUIET_MS);
  assert.deepEqual(s.writes(), ['one', 'two']);
});

test('a refusal before the first step types nothing', async () => {
  for (const [code, event] of [
    ['SHELL_PRIVATE', (s) => { s.user('x'); s.end(); s.session.setAccess('private'); }],
    ['SHELL_READ_ONLY', (s) => { s.user('x'); s.session.setAccess('read'); }],
    ['SHELL_NOT_RUNNING', (s) => { s.user('x'); s.end(); }],
    ['USER_TYPING', (s) => s.user('x')],
  ]) {
    const s = await ready();
    event(s);
    const w = await s.type(THREE);
    assert.equal(w.error?.code, code);
    assert.doesNotMatch(s.writes().join(''), /one|two|SECRET/, code);
    assert.doesNotMatch(w.error.error, /two|SECRET/, code);
    assert.deepEqual([s.clock.pending(), s.listeners()], [0, 0], code);
  }
});

test('the user typing or lowering access to read in the last wait does not end it: everything was sent', async () => {
  const s = await ready();
  const w = await s.type({ text: 'one' });
  s.user('x');
  s.session.setAccess('read');
  await s.pass(QUIET_SETTLED_MS - 1);
  assert.equal(w.settled, false);
  await s.pass(1);
  assert.deepEqual(typedOf(w.result), [1, 0, 'quiet']);
});

test('two sequences at once never mix silently: the first to be overtaken stops and says so', async () => {
  const s = await ready();
  const a = await s.type({ steps: [step('a1'), step('a2'), step('a3')] });
  await s.pass(100);
  const b = await s.type({ steps: [step('b1'), step('b2'), step('b3')] });
  for (let i = 0; i < 3; i++) await s.pass(STEP_QUIET_MS);
  await s.pass(QUIET_SETTLED_MS);
  assert.deepEqual([typedOf(a.result), typedOf(b.result)], [[1, 2, 'other-input'], [3, 0, 'quiet']]);
  assert.deepEqual(s.writes(), ['a1', 'b1', 'b2', 'b3']);
});

test('an invalid step types nothing at all, and the refusal names its place but not its text', async () => {
  for (const [place, steps] of [
    ['steps[2].keys[0]', [step('one'), step('two'), { keys: ['SECRET'] }]],
    ['steps[1].text', [step('one'), step('SECRET\x03')]],
    ['steps[1].text', [step('one'), { text: 7 }]],
    ['steps[1].text', [step('one'), step('SECRET'.repeat(6000))]],
    ['steps[1].text', [step('one'), {}]],
    ['steps[1].keys', [step('one'), { keys: 'SECRET' }]],
    ['steps[1].quietMs', [step('one'), step('two', { quietMs: 99 })]],
    ['steps[1]', [step('one'), step('two', { SECRET: 1 })]],
    ['steps[1]', [step('one'), 'SECRET']],
    ['steps', []],
    ['steps', Array(101).fill(step('x'))],
    ['steps', { text: 'SECRET' }],
  ]) {
    const s = await ready();
    const w = await s.type({ steps });
    assert.equal(w.error?.code, 'INVALID_ARGUMENT', place);
    assert.ok(w.error.error.startsWith(`${place} `), `${place} in: ${w.error.error}`);
    assert.doesNotMatch(w.error.error, /SECRET/);
    assert.deepEqual(s.writes(), [], place);
  }
  const s = await ready();
  for (const more of [{ text: 'x' }, { keys: ['Enter'] }, { quietMs: 200 }]) assert.equal((await s.type({ steps: [step('one')], ...more })).error?.code, 'INVALID_ARGUMENT');
  for (const timeoutMs of [0, 100_001]) assert.equal((await s.type({ text: 'x', timeoutMs })).error?.code, 'INVALID_ARGUMENT');
  assert.deepEqual(s.writes(), []);
});

test('a hang-up sends nothing more and leaves no timer and no listener', async () => {
  for (const [typed, advance] of [[1, 0], [2, STEP_QUIET_MS]]) {
    const s = await ready();
    const hangup = new AbortController();
    const w = await s.type({ steps: [step('one'), step('two')] }, { signal: hangup.signal });
    if (advance) await s.pass(advance);
    hangup.abort(new Error('gone'));
    await s.pass(60_000);
    assert.equal(w.error?.message, 'gone');
    assert.equal(s.writes().length, typed);
    assert.deepEqual([s.clock.pending(), s.listeners(), getEventListeners(hangup.signal, 'abort').length], [0, 0, 0]);
  }
  // After everything was sent.
  const last = await ready();
  const hangup = new AbortController();
  const gone = await last.type({ text: 'one\n' }, { signal: hangup.signal });
  assert.deepEqual([gone.settled, last.clock.pending(), last.listeners()], [false, 1, 1]);
  hangup.abort(new Error('gone'));
  await last.turns();
  assert.equal(gone.error?.message, 'gone');
  assert.deepEqual([last.clock.pending(), last.listeners(), getEventListeners(hangup.signal, 'abort').length, last.writes()], [0, 0, 0, ['one\r']]);
  const s = await ready();
  const w = await s.type({ text: 'one' }, { signal: AbortSignal.abort(new Error('gone')) });
  assert.deepEqual([w.error?.message, s.writes()], ['gone', []]);
});

const waitFor = (s, since) => s.call('wait_shell', { command: true, since, timeoutMs: 1000 });

// Invariant: a wait for the command from the returned `since` always reaches the command that still runs.
test('since belongs to the command still running, else to the last Enter, else to the last step', async () => {
  // A start step and an answer step.
  const a = await ready();
  const w = await a.type({ steps: [step('./deploy\n'), step('yes\n')] });
  a.print(`./deploy\r\n${MARK('C')}sure? `);
  await a.pass(STEP_QUIET_MS);
  a.print('yes\r\n');
  await a.pass(QUIET_SETTLED_MS);
  assert.deepEqual([w.result.running, w.result.commands], [true, []]);
  a.print(`done\r\n${PROMPT(5)}`);
  const end = await waitFor(a, w.result.since);
  assert.deepEqual([end.reason, end.commands.map((c) => c.exitCode)], ['command', [5]]);

  // A command that finished before the one still running.
  const b = await ready();
  const x = await b.type({ steps: [step('first\n'), step('second\n'), step('y')] });
  b.print(`first\r\n${MARK('C')}1\r\n${PROMPT(3)}`);
  await b.pass(STEP_QUIET_MS);
  const second = b.session.output.end;
  b.print(`second\r\n${MARK('C')}2`);
  await b.pass(STEP_QUIET_MS);
  await b.pass(QUIET_SETTLED_MS);
  assert.deepEqual([x.result.running, x.result.commands, x.result.since], [true, [{ exitCode: 3, output: '1\n' }], second]);
  b.print(PROMPT(6));
  assert.deepEqual((await waitFor(b, x.result.since)).commands, [{ exitCode: 6, output: '2' }]);

  // Nothing runs any more.
  const c = await ready();
  const y = await c.type({ steps: [step('first\n'), step('ab'), step('cd')] });
  c.print(`first\r\n${MARK('C')}${PROMPT()}`);
  await c.pass(STEP_QUIET_MS);
  c.print('ab');
  await c.pass(STEP_QUIET_MS);
  await c.pass(QUIET_SETTLED_MS);
  assert.deepEqual([y.result.running, y.result.since], [false, 2]);
  const z = await c.type({ steps: [step('e'), step('f')] });
  c.print('e');
  await c.pass(STEP_QUIET_MS);
  await c.pass(QUIET_SETTLED_MS);
  assert.equal(z.result.since, c.session.output.end);
});

// Invariant: the agreed rule for `since` holds for each command that can still give a result, whatever `untracked` says for the moment.
test('since reaches a command whose result is only out of reach for the moment', async () => {
  // Full-screen, and answered in the same call.
  const a = await ready();
  const full = await a.type({ steps: [step('tui\n'), step('a\n')] });
  a.print(`tui\r\n${MARK('C')}\x1b[?1049h`);
  await a.pass(STEP_QUIET_MS);
  a.print('a');
  await a.pass(QUIET_SETTLED_MS);
  assert.deepEqual([full.result.running, full.result.since], [false, 2]);
  a.print(`\x1b[?1049l${PROMPT(6)}`);
  assert.deepEqual((await waitFor(a, full.result.since)).commands.map((c) => c.exitCode), [6]);

  // Not started, because a quote is open, with a later step that presses no Enter.
  const b = await ready();
  const quote = await b.type({ steps: [step('echo "x\n'), step('y')], timeoutMs: 20_000 });
  b.print('echo "x\r\n> ');
  await b.pass(STEP_QUIET_MS);
  b.print('y');
  for (let ms = 0; ms < 6000; ms += 400) { b.print('.'); await b.pass(400); }
  await b.pass(QUIET_SETTLED_MS);
  assert.deepEqual([quote.result.untracked, quote.result.running, quote.result.since], ['not-started', false, 2]);
  b.print(PROMPT(0));
  assert.deepEqual((await waitFor(b, quote.result.since)).reason, 'command');

  // Typed long before the first prompt, which comes after all.
  const c = setup();
  await c.pass(20_000);
  const early = await c.type({ steps: [step('x\n'), step('y')] });
  await c.pass(STEP_QUIET_MS);
  await c.pass(QUIET_SETTLED_MS);
  assert.deepEqual([early.result.untracked, early.result.running, early.result.since], ['unsupported', false, 0]);
  c.print(`${PROMPT(0, 1)}${MARK('C')}${PROMPT(7)}`);
  assert.deepEqual((await waitFor(c, early.result.since)).commands.map((x) => x.exitCode), [7]);
});

// Invariant: an agent that reads only the text view can go on waiting after every end that leaves something to wait for.
test('the text view names the since of the JSON after every end but a finished command and an ended shell', async () => {
  const one = { text: 'x\n' };
  const two = { steps: [step('x\n'), step('y\n')] };
  const running = `x\r\n${MARK('C')}out`;
  for (const [what, args, event, ended, named, before = ''] of [
    ['a command still runs', one, (s) => s.print(running), [1, 0, 'quiet'], true],
    ['a full-screen program shows', one, (s) => s.print(`${running}\x1b[?1049hvim`), [1, 0, 'quiet'], true],
    ['typed into a running program', one, (s) => s.print('x\r\nout'), [1, 0, 'quiet'], true, 'prog\r'],
    ['no Enter was typed', { text: 'x' }, (s) => s.print('x'), [1, 0, 'quiet'], true],
    ['the time was up in the last wait', { ...one, timeoutMs: 1000 }, (s) => s.print(running), [1, 0, 'timeout'], true],
    ['the time was up between the steps', { ...two, timeoutMs: 100 }, (s) => s.print(running), [1, 1, 'timeout'], true],
    ['the user typed', two, (s) => s.user('k'), [1, 1, 'user-typed'], true],
    ['another agent typed', two, (s) => { s.session.type(Buffer.from('other')); }, [1, 1, 'other-input'], true],
    ['access was lowered to read', two, (s) => s.session.setAccess('read'), [1, 1, 'access'], true],
    ['the command finished', one, (s) => s.print(`${running}\r\n${PROMPT(4)}`), [1, 0, 'command'], false],
    ['the shell ended', one, (s) => s.end(3), [1, 0, 'exit'], false],
    ['the shell ended between the steps', two, (s) => s.end(3), [1, 1, 'exit'], false],
  ]) {
    const s = await ready();
    if (before) {
      s.session.type(Buffer.from(before));
      s.print(`${before}\n${MARK('C')}`);
      await s.turns();
    }
    const w = await s.type(args);
    event(s);
    await s.turns();
    for (let ms = 0; ms < 3000 && !w.settled; ms += 100) await s.pass(100);
    assert.deepEqual(typedOf(w.result), ended, what);
    const since = /^.*, position \d+, since (\d+)/.exec(VIEWS.type_shell(w.result))?.[1];
    assert.equal(since, named ? String(w.result.since) : undefined, what);
    if (!named) continue;
    s.print('LATER');
    const found = await s.call('wait_shell', { text: ['LATER'], since: Number(since), timeoutMs: 1000 });
    assert.equal(found.reason, 'text', what);
  }
});

// Invariant: a command wait answers for the input at `since` and for no other, whatever was typed before or after it.
test('once commands were typed, each since gives its own command, and every other position is refused', async () => {
  const s = await ready();
  const results = new Map();
  for (const [line, exitCode] of [['first', 3], ['second', 4]]) {
    const w = await s.type({ text: `${line}\n` });
    s.print(`${line}\r\n${MARK('C')}out of ${line}\r\n${PROMPT(exitCode)}`);
    await s.turns();
    results.set(w.result.since, [{ exitCode, output: `out of ${line}\n` }]);
    await s.pass(10_000);
  }
  const noEnter = await s.type({ text: 'abc' });
  s.print('abc');
  await s.pass(QUIET_SETTLED_MS);
  assert.equal(results.size, 2);
  assert.ok(!results.has(noEnter.result.since) && noEnter.result.since < s.session.output.end);
  for (let since = 0; since <= s.session.output.end; since++) {
    const got = await waitFor(s, since).then((r) => [r.reason, r.commands], (e) => e.code);
    assert.deepEqual(got, results.has(since) ? ['command', results.get(since)] : 'INVALID_ARGUMENT', `since ${since}`);
  }
});

// Invariant: input a silent program reads, at the position its command was typed at, does not hide that command.
test('since reaches a command that was answered at its own position, before and after it finishes', async () => {
  for (const finishedFirst of [true, false]) {
    const s = await ready();
    const w = await s.type({ steps: [step('ask\n'), step('a\n')] });
    s.print(MARK('C'));
    await s.pass(STEP_QUIET_MS);
    await s.pass(QUIET_SETTLED_MS);
    assert.deepEqual([w.result.running, w.result.commands, w.result.since], [true, [], s.session.output.end], 'nothing was printed');
    const finish = () => s.print(`${MARK('E')}${PROMPT(6)}`);
    if (finishedFirst) finish();
    const wait = waitFor(s, w.result.since);
    await s.turns();
    if (!finishedFirst) finish();
    const end = await wait;
    assert.deepEqual([end.reason, end.commands.map((c) => c.exitCode)], ['command', [6]], `finished first: ${finishedFirst}`);
  }
});

test('nothing is running in a shell that has ended', async () => {
  for (const args of [{ text: 'exit 3\n' }, { steps: [step('exit 3\n'), step('more')] }]) {
    const s = await ready();
    const w = await s.type(args);
    s.print(`exit 3\r\n${MARK('C')}`);
    s.end(3);
    await s.turns();
    assert.deepEqual([w.result.reason, w.result.running], ['exit', false]);
    assert.doesNotMatch(VIEWS.type_shell(w.result), /running/i);
  }
});

// Invariant: only what comes after an input is its doing, also when nothing was printed in between.
test('a cursor move just before the call makes neither a screen nor a sooner end', async () => {
  const s = await ready();
  s.print('clear\r\n\x1b[H\x1b[2J');
  await s.pass(10_000);
  const wait = async (args) => {
    const call = s.call('wait_shell', { quietMs: 100, ...args });
    await s.turns();
    await s.pass(100);
    return call;
  };
  assert.equal((await wait({})).view, 'output', 'nor for a wait without since');
  const w = await s.type({ text: 'x\n' });
  s.print(MARK('C'));
  await s.pass(QUIET_RUNNING_MS - 1);
  assert.equal(w.settled, false);
  await s.pass(1);
  assert.deepEqual([w.result.reason, w.result.view, w.result.running], ['quiet', 'output', true]);
  s.print(PROMPT(0));
  assert.equal((await waitFor(s, w.result.since)).view, 'output');
  // The same position, but the move comes after the input.
  s.print('\r\n\x1b[H');
  await s.pass(10_000);
  const drawn = await s.type({ text: 'y' });
  s.print('\x1b[H');
  await s.pass(QUIET_SETTLED_MS);
  assert.equal(drawn.result.view, 'screen');
  assert.equal((await wait({ since: drawn.result.since })).view, 'screen');
});

test('the result holds the output from the first step on, and the commands of all steps', async () => {
  const s = await ready();
  const w = await s.type({ steps: [step('a\n'), step('b\n')] });
  s.print(`a\r\n${MARK('C')}one\r\n${PROMPT(1)}`);
  await s.pass(STEP_QUIET_MS);
  s.print(`b\r\n${MARK('C')}two\r\n${PROMPT(2)}`);
  await s.turns();
  const r = w.result;
  assert.deepEqual([r.reason, r.commands], ['command', [{ exitCode: 1, output: 'one\n' }, { exitCode: 2, output: 'two\n' }]]);
  assert.deepEqual([r.view, r.from, r.text, r.position], ['output', 2, 'a\none\n$ b\ntwo\n$ ', s.session.output.end]);
});
