import { getEventListeners } from 'node:events';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FIRST_PROMPT_MS, NOT_STARTED_MS, SPLIT_GRACE_MS } from '../lib/commandTracker.js';
import { LOG_MAX_CHARS } from '../lib/outputLog.js';
import { Session } from '../lib/session.js';
import { createSessionManager } from '../lib/sessionManager.js';
import { buildSpec } from '../lib/shellLaunch.js';
import { waitForShell } from '../lib/shellWait.js';
import { createTools } from '../lib/tools.js';
import { StubSocket, callTool, fakeClock, pressKeys, quietLog, toolHarness, turns, until, noObservers } from './helpers.mjs';

function setup({ reportsCommands = false } = {}) {
  const upstream = new StubSocket();
  const clock = fakeClock();
  const session = new Session({ id: 'id-1', project: 'alpha', worktree: null, upstream, cols: 40, rows: 10, log: quietLog, openedBy: 'agent', reportsCommands, now: clock.now });
  let listeners = 0;
  const onChange = session.onChange.bind(session);
  session.onChange = (fn) => { const off = onChange(fn); listeners++; return () => { listeners--; off(); }; };
  const wait = (o = {}) => {
    const w = { settled: false };
    w.done = waitForShell({
      session, texts: [], quietMs: null, timeoutMs: 1000, since: session.output.end, callPosition: session.output.end, calledAt: clock.now(),
      whenPrivate: () => new Error('made private'), clock, ...o,
    }).finally(() => { w.settled = true; });
    return w;
  };
  return { session, upstream, clock, wait, listeners: () => listeners, print: (text) => upstream.emit('message', Buffer.from(text), true) };
}

test('text: the earliest of the wanted texts ends the wait, with its line and position', async () => {
  const { wait, print, clock, listeners } = setup();
  print('old\r\n');
  const w = wait({ texts: ['later', 'READY'] });
  print('server RE');
  print('ADY on 80\r\nlater');
  const r = await w.done;
  assert.deepEqual(r, {
    reason: 'text', match: { text: 'READY', line: 'server READY on 80', position: 11, beforeCall: false },
    commands: [], finished: [], untracked: null, missed: false,
  });
  assert.deepEqual([clock.pending(), listeners()], [0, 0]);
});

test('text is literal and case-sensitive', async () => {
  const { wait, print, clock } = setup();
  const w = wait({ texts: ['a.c', '$'] });
  print('abc A.C');
  clock.advance(1000);
  assert.equal((await w.done).reason, 'timeout');
});

test('output from before the wait is not a match; since makes it one, marked beforeCall', async () => {
  const { wait, print, clock, session } = setup();
  print('READY\r\n');
  const fresh = wait({ texts: ['READY'] });
  clock.advance(1000);
  assert.equal((await fresh.done).reason, 'timeout');
  const back = await wait({ texts: ['READY'], since: 0 }).done;
  assert.deepEqual([back.reason, back.match.beforeCall, back.match.position], ['text', true, 0]);
  print('REA');
  const spanning = wait({ texts: ['READY'], since: session.output.end - 3 });
  print('DY');
  assert.equal((await spanning.done).match.beforeCall, false, 'a text completed after the call is new');
});

test('quiet: counts from the later of the call and the last output, escape sequences included', async () => {
  const { wait, print, clock } = setup();
  const w = wait({ quietMs: 200 });
  clock.advance(150);
  print('\x1b[1m');
  clock.advance(199);
  await Promise.resolve();
  assert.equal(w.settled, false);
  clock.advance(1);
  assert.equal((await w.done).reason, 'quiet');
});

test('exit: an ended shell ends the wait, at once when it had already ended, and so does a kill', async () => {
  const a = setup();
  const w = a.wait({ quietMs: 200 });
  a.upstream.emit('message', Buffer.from(JSON.stringify({ type: 'exit', code: 0 })), false);
  assert.equal((await w.done).reason, 'exit');
  assert.equal((await a.wait().done).reason, 'exit');
  const b = setup();
  const killed = b.wait();
  b.session.kill();
  assert.equal((await killed.done).reason, 'exit');
  assert.equal(b.session.state.kind, 'ended');
});

test('timeout: ends a wait nothing else ended', async () => {
  const { wait, clock } = setup();
  const w = wait({ quietMs: 5000, texts: ['x'] });
  clock.advance(999);
  await Promise.resolve();
  assert.equal(w.settled, false);
  clock.advance(1);
  const r = await w.done;
  assert.deepEqual([r.reason, r.match], ['timeout', null]);
});

test('text wins over exit, exit over quiet, quiet over timeout', async () => {
  const a = setup();
  a.print('bye');
  a.upstream.close(1006);
  assert.equal((await a.wait({ texts: ['bye'], since: 0 }).done).reason, 'text');
  assert.equal((await a.wait({ texts: ['nope'], since: 0, quietMs: 0 }).done).reason, 'exit');
  const b = setup();
  const w = b.wait({ quietMs: 1000, timeoutMs: 1000 });
  b.clock.advance(1000);
  assert.equal((await w.done).reason, 'quiet');
});

test('lowering access to private ends the wait with the refusal; read does not', async () => {
  const { session, wait, clock, listeners } = setup();
  const w = wait();
  session.setAccess('read');
  await Promise.resolve();
  assert.equal(w.settled, false);
  session.setAccess('private');
  await assert.rejects(w.done, /made private/);
  assert.deepEqual([clock.pending(), listeners()], [0, 0]);
});

test('an abort ends the wait and leaves no listener and no timer', async () => {
  const { wait, clock, listeners } = setup();
  const hangup = new AbortController();
  const w = wait({ signal: hangup.signal, quietMs: 500 });
  assert.deepEqual([clock.pending(), listeners()], [1, 1]);
  hangup.abort(new Error('gone'));
  await assert.rejects(w.done, /gone/);
  assert.deepEqual([clock.pending(), listeners()], [0, 0]);
  await assert.rejects(wait({ signal: hangup.signal }).done, /gone/);
  assert.deepEqual([clock.pending(), listeners()], [0, 0]);
});

const MARK = (body) => `\x1b]7717;42;${body}\x07`;
const PROMPT = (status = 0, more = 0) => `${MARK(`P;${status};${more}`)}$ `;

// A shell at its first prompt that an agent typed `text` into, and a wait for its commands.
function typedInto(text, o) {
  const s = setup({ reportsCommands: true });
  s.print(PROMPT());
  const since = s.session.type(Buffer.from(text));
  const waitFor = (more) => s.wait({ typed: s.session.commands.recordAt(since), since, timeoutMs: 60_000, ...more });
  return { ...s, since, waitFor, w: waitFor(o) };
}
const ended = (r) => [r.reason, r.untracked, r.commands];

test('command: the finished command ends the wait with its exit code and output, also when it finished before the call', async () => {
  const { w, print, waitFor, clock, listeners } = typedInto('make\r');
  print(`make\r\n${MARK('C')}built\r\n`);
  await Promise.resolve();
  assert.equal(w.settled, false);
  print(PROMPT(2));
  const r = await w.done;
  assert.deepEqual(ended(r), ['command', null, [{ exitCode: 2, output: 'built\n' }]]);
  assert.equal(r.match, null);
  assert.deepEqual(ended(await waitFor().done), ended(r));
  assert.deepEqual([clock.pending(), listeners()], [0, 0]);
});

// Invariant: an agent is told whenever a command's output is not all there.
test('missed tells that part of a command\'s output was discarded, also the part before since', async () => {
  const long = typedInto('make\r');
  long.print(`${MARK('C')}first${'x'.repeat(LOG_MAX_CHARS)}${PROMPT()}`);
  const r = await long.w.done;
  assert.deepEqual([r.reason, r.missed, r.commands[0].output.includes('first')], ['command', true, false]);

  const s = setup({ reportsCommands: true });
  s.print(`${PROMPT()}${'x'.repeat(LOG_MAX_CHARS)}`);
  const since = s.session.type(Buffer.from('\r'));
  s.print(`\r\n${PROMPT()}`);
  const empty = await s.wait({ typed: s.session.commands.recordAt(since), since }).done;
  assert.deepEqual([empty.commands[0].exitCode, empty.missed], [null, true]);

  const whole = typedInto('x\r');
  whole.print(`${MARK('C')}out${PROMPT()}`);
  assert.equal((await whole.w.done).missed, false);
});

test('missed tells that output after since was discarded, also when the command\'s own output is whole', async () => {
  const s = typedInto('x\r');
  s.print(`${'b'.repeat(LOG_MAX_CHARS)}${MARK('C')}out${PROMPT()}`);
  const r = await s.w.done;
  assert.deepEqual([r.reason, r.commands, r.missed], ['command', [{ exitCode: 0, output: 'out' }], true]);
});

test('a wait that ends by itself leaves no listener on the abort signal', async () => {
  const { signal } = new AbortController();
  const s = typedInto('x\r', { signal });
  assert.equal(getEventListeners(signal, 'abort').length, 1);
  s.print(`${MARK('C')}${PROMPT()}`);
  assert.equal((await s.w.done).reason, 'command');
  assert.equal(getEventListeners(signal, 'abort').length, 0);
});

// Invariant: what the terminal sends by itself is not the user typing, so it takes nothing from the agent.
test('focus and mouse reports leave an agent\'s input tracked', async () => {
  for (const report of ['\x1b[I', '\x1b[<0;10;5M']) {
    const s = typedInto('x\r');
    const page = new StubSocket();
    s.session.attach(page, {});
    page.emit('message', Buffer.from(report), true);
    s.print(`${MARK('C')}${PROMPT()}`);
    assert.deepEqual(ended(await s.w.done), ['command', null, [{ exitCode: 0, output: '' }]], JSON.stringify(report));
    page.emit('message', Buffer.from(report), true);
    const next = s.session.type(Buffer.from('y\r'));
    s.print(`${MARK('C')}${PROMPT(3)}`);
    assert.deepEqual(ended(await s.wait({ typed: s.session.commands.recordAt(next), since: next }).done), ['command', null, [{ exitCode: 3, output: '' }]], `${JSON.stringify(report)} just before typing`);
  }
});

test('text wins over command, command over exit, exit over untracked, untracked over quiet', async () => {
  const a = typedInto('exit\r');
  a.print(`${MARK('C')}bye${PROMPT(1)}`);
  a.upstream.close(1006);
  assert.equal((await a.waitFor({ texts: ['bye'] }).done).reason, 'text');
  assert.equal((await a.waitFor({ texts: ['nope'], quietMs: 0 }).done).reason, 'command');

  const b = typedInto('x\r', { quietMs: 60_000 });
  b.print(`${MARK('C')}? `);
  const later = b.session.type(Buffer.from('y\r'));
  const again = { typed: b.session.commands.recordAt(later), quietMs: 0 };
  assert.deepEqual(ended(await b.waitFor(again).done), ['untracked', 'program-running', []]);
  b.upstream.close(1006);
  assert.deepEqual(ended(await b.waitFor(again).done), ['exit', null, []]);
});

test('untracked ends the wait at once, also with a text to wait for, and when it becomes so during the wait', async () => {
  const none = setup();
  none.session.type(Buffer.from('x\r'));
  const r = await none.wait({ typed: none.session.commands.recordAt(0), texts: ['READY'], quietMs: 500 }).done;
  assert.deepEqual([ended(r), none.clock.now()], [['untracked', 'unsupported', []], 0]);

  const s = typedInto('a\rb\r', { texts: ['READY'] });
  const page = new StubSocket();
  s.session.attach(page, {});
  s.print(`${MARK('C')}mine\r\n`);
  pressKeys(page, 'x\r');
  await Promise.resolve();
  assert.equal(s.w.settled, false, 'the running command is still the agent\'s');
  s.print(PROMPT(0, 1));
  assert.deepEqual(ended(await s.w.done), ['untracked', 'user-typed', [{ exitCode: 0, output: 'mine\n' }]]);

  const t = typedInto('a\r');
  t.session.attach(page, {});
  pressKeys(page, 'x');
  assert.deepEqual(ended(await t.w.done), ['untracked', 'user-typed', []], 'without any output');
});

test('time ends a command wait: the grace period, a line that never starts, a shell that never prompts', async () => {
  const until = async ({ w, clock }, ms) => {
    clock.advance(ms - 1);
    await Promise.resolve();
    assert.equal(w.settled, false);
    clock.advance(1);
    return ended(await w.done);
  };
  const split = typedInto('cat <<X\ra\rX\r');
  split.clock.advance(1000);
  split.print(`${MARK('C')}a\r\n${PROMPT()}`);
  assert.deepEqual(await until(split, SPLIT_GRACE_MS), ['command', null, [{ exitCode: 0, output: 'a\n' }]]);

  assert.deepEqual(await until(typedInto('echo "\r'), NOT_STARTED_MS), ['untracked', 'not-started', []]);

  const starting = setup({ reportsCommands: true });
  starting.session.type(Buffer.from('x\r'));
  const w = starting.wait({ typed: starting.session.commands.recordAt(0), timeoutMs: 60_000 });
  assert.deepEqual(await until({ w, clock: starting.clock }, FIRST_PROMPT_MS), ['untracked', 'unsupported', []]);
});

// Invariant: the screen is judged only once the mirror has caught up with the marks.
test('a full-screen program ends a command wait; one that just ended does not', async () => {
  const s = typedInto('git log\r');
  s.print(`${MARK('C')}\x1b[?1049h`);
  assert.deepEqual(ended(await s.w.done), ['untracked', 'full-screen', []]);
  s.print(`\x1b[?1049l${PROMPT()}`);
  assert.deepEqual(ended(await s.waitFor().done), ['command', null, [{ exitCode: 0, output: '' }]], 'a later wait gets the result');

  const two = typedInto('less x\rmake\r');
  two.print(`${MARK('C')}\x1b[?1049h`);
  assert.deepEqual((await two.w.done).untracked, 'full-screen');
  await two.session.flush();
  two.print(`\x1b[?1049l${PROMPT(0, 1)}${MARK('C')}`);
  const next = two.waitFor();
  await two.session.flush();
  await Promise.resolve();
  assert.equal(next.settled, false);
  two.print(PROMPT(3));
  assert.deepEqual((await next.done).commands.map((c) => c.exitCode), [0, 3]);
});

test('an abort or a lowered access ends a command wait, with no listener and no timer left', async () => {
  const hangup = new AbortController();
  const a = typedInto('x\r', { signal: hangup.signal });
  assert.deepEqual([a.clock.pending(), a.listeners()], [1, 1]);
  a.print(MARK('C'));
  assert.deepEqual([a.clock.pending(), a.listeners()], [1, 1]);
  hangup.abort(new Error('gone'));
  await assert.rejects(a.w.done, /gone/);
  assert.deepEqual([a.clock.pending(), a.listeners()], [0, 0]);
  const b = typedInto('x\r');
  b.session.setAccess('private');
  await assert.rejects(b.w.done, /made private/);
  assert.deepEqual([b.clock.pending(), b.listeners()], [0, 0]);
});

// `wait_shell` on the fake clock. `lookup` runs while cc is asked about the caller.
function toolWait({ session, clock }, args, lookup = () => {}) {
  const callers = async () => { await Promise.resolve(); lookup(); return { conductor: true, planMode: false }; };
  const w = { settled: false };
  w.done = createTools({ manager: { get: () => session }, callers, clock, observers: noObservers }).call('wait_shell', { shell: 'id-1', ...args }, 'main').then((r) => r.result).finally(() => { w.settled = true; });
  return w;
}

test('quiet time runs during the caller lookup, from the call or the last output in it', async () => {
  const silent = setup();
  silent.print('old');
  const r = await toolWait(silent, { quietMs: 200 }, () => silent.clock.advance(200)).done;
  assert.deepEqual([r.reason, silent.clock.now()], ['quiet', 200], 'a lookup as long as the quiet time leaves nothing to wait for');

  const printing = setup();
  const w = toolWait(printing, { quietMs: 200 }, () => {
    printing.clock.advance(100);
    printing.print('x');
    printing.clock.advance(50);
  });
  await turns(printing.session);
  printing.clock.advance(149);
  await turns(printing.session);
  assert.equal(w.settled, false);
  printing.clock.advance(1);
  assert.deepEqual([(await w.done).reason, printing.clock.now()], ['quiet', 300]);
});

test('quiet time never starts before the call', async () => {
  const t = setup();
  t.print('old');
  t.clock.advance(5000);
  const w = toolWait(t, { quietMs: 200 });
  await turns(t.session);
  t.clock.advance(199);
  await turns(t.session);
  assert.equal(w.settled, false);
  t.clock.advance(1);
  assert.equal((await w.done).reason, 'quiet');
});

test('alreadyOnScreen describes the screen at the call, not output that came just after it', async () => {
  const before = setup();
  before.print('READY');
  const seen = toolWait(before, { text: ['READY'], timeoutMs: 10 });
  before.print('\x1b[2J');
  await turns(before.session);
  before.clock.advance(10);
  const r = await seen.done;
  assert.deepEqual([r.reason, r.alreadyOnScreen], ['timeout', true]);

  const after = setup();
  const w = toolWait(after, { text: ['READY'] });
  after.print('READY');
  assert.deepEqual(await w.done.then((x) => [x.reason, x.alreadyOnScreen]), ['text', false]);

  const during = setup();
  const d = await toolWait(during, { text: ['READY'] }, () => during.print('READY')).done;
  assert.deepEqual([d.reason, d.alreadyOnScreen], ['text', false]);
});

// Invariant: the agent's input itself ends the wait; no output and no timer does.
test('a running wait_shell ends when an agent\'s new input takes its record away', async () => {
  const s = setup({ reportsCommands: true });
  s.print(PROMPT());
  const since = s.session.type(Buffer.from('a\r'));
  const w = toolWait(s, { command: true, since, timeoutMs: 60_000 });
  await turns(s.session);
  assert.equal(w.settled, false);
  s.session.type(Buffer.from('b\r'));
  await turns(s.session);
  assert.equal(w.settled, true);
  assert.deepEqual([ended(await w.done), s.clock.now()], [['untracked', 'other-input', []], 0]);
});

// A shell of login shell `shell`, opened by the real manager, and the tools on a clock that never moves; `timers` counts what they set.
async function opened(shell) {
  const upstream = new StubSocket();
  const clock = { ...fakeClock(), timers: 0 };
  const { setTimeout: set } = clock;
  clock.setTimeout = (...a) => { clock.timers++; return set(...a); };
  const manager = createSessionManager({
    cc: { projectLocation: async () => ({ system: 'local', remoteId: null }), openTerminal: async () => upstream },
    shellLaunch: { specFor: async (o) => buildSpec({ ...o, shell, base: '/b', dir: '/d' }) },
    probe: { noteRefusal() {}, noteSuccess() {} }, log: quietLog,
  });
  const session = await manager.create({ project: 'alpha', worktree: null, cols: 80, rows: 24, openedBy: 'agent', name: 'x' });
  const tools = createTools({ manager, callers: async () => ({ conductor: true, planMode: false }), clock, observers: noObservers });
  const use = async (tool, args) => (await tools.call(tool, { shell: session.id, ...args }, 'main')).result;
  return { session, clock, use, print: (text) => upstream.emit('message', Buffer.from(text), true) };
}

test('a bash or zsh the manager opened tracks input typed before its first prompt', async () => {
  for (const shell of ['/bin/bash', '/usr/bin/zsh']) {
    const s = await opened(shell);
    const typed = s.use('type_shell', { text: 'early\n' });
    await turns(s.session);
    s.print(`${PROMPT(0, 1)}${MARK('C')}out${PROMPT(6)}`);
    const finished = ['command', null, [{ exitCode: 6, output: 'out' }]];
    const r = await typed;
    assert.deepEqual(ended(r), finished, shell);
    assert.deepEqual(ended(await s.use('wait_shell', { command: true, since: r.since })), finished, shell);
    s.session.kill();
  }
});

test('another login shell is unsupported without any time passing', async () => {
  const s = await opened('/usr/bin/fish');
  const since = s.session.type(Buffer.from('x\r'));
  const w = { result: null };
  void s.use('wait_shell', { command: true, since, timeoutMs: 60_000 }).then((r) => { w.result = r; });
  await turns(s.session);
  assert.ok(w.result, 'the wait goes on while the clock stands still');
  assert.deepEqual([ended(w.result), s.clock.timers], [['untracked', 'unsupported', []], 0]);
  s.session.kill();
});

const withTools = (fn) => async () => {
  const h = await toolHarness();
  try { await fn(h); } finally { await h.close(); }
};

test('waiting from the since type_shell returned catches output printed in between', withTools(async (h) => {
  const s = await h.openAs('main');
  await h.print(s, 'READY old\r\n');
  const { since } = await h.use('main', 'type_shell', { shell: s.shell, text: 'go\n', quietMs: 100 });
  await h.print(s, 'READY new\r\n');
  const r = await h.use('main', 'wait_shell', { shell: s.shell, text: ['READY'], since, timeoutMs: 2000 });
  assert.deepEqual([r.reason, r.match.line, r.match.beforeCall, r.text], ['text', 'READY new', true, 'READY new\n']);
}));

test('a text on the screen before the call is reported as such, never as a match', withTools(async (h) => {
  const s = await h.openAs('main');
  await h.print(s, `${'w'.repeat(118)}READY\r\n`);
  const r = await h.use('main', 'wait_shell', { shell: s.shell, text: ['READY'], timeoutMs: 20 });
  assert.deepEqual([r.reason, r.match, r.alreadyOnScreen, r.text], ['timeout', null, true, ''], 'the text wraps at the 120th column');
  const other = await h.use('main', 'wait_shell', { shell: s.shell, text: ['ready'], timeoutMs: 20 });
  assert.equal(other.alreadyOnScreen, false);
}));

test('output printed while cc is asked about the caller counts as after the call', withTools(async (h) => {
  const s = await h.openAs('main');
  const row = h.fake.instances[0];
  // cc prints READY before it answers the lookup.
  Object.defineProperty(row, 'project', { enumerable: true, get() { s.term.ws.send(Buffer.from('READY')); return 'alpha'; } });
  const r = await h.use('main', 'wait_shell', { shell: s.shell, text: ['READY'], timeoutMs: 2000 });
  assert.deepEqual([r.reason, r.match.position, r.match.beforeCall], ['text', 0, false]);
}));

test('through the tool: privacy refuses the waiting call, a close ends it with exit, a hangup frees the shell', withTools(async (h) => {
  const s = await h.openAs('main');
  const waiting = h.use('main', 'wait_shell', { shell: s.shell, timeoutMs: 5000 });
  await new Promise((r) => setTimeout(r, 30));
  await h.setAccess(s.shell, 'private');
  assert.equal((await waiting).code, 'SHELL_PRIVATE');
  await h.setAccess(s.shell, 'type');
  const hangup = new AbortController();
  const gone = callTool(h.plugin.port, 'main', 'wait_shell', { shell: s.shell, timeoutMs: 5000 }, { signal: hangup.signal });
  setTimeout(() => hangup.abort(), 30);
  await assert.rejects(gone);
  const last = h.use('main', 'wait_shell', { shell: s.shell, timeoutMs: 5000 });
  await new Promise((r) => setTimeout(r, 30));
  await h.use('boss', 'close_shell', { shell: s.shell });
  const r = await last;
  assert.deepEqual([r.reason, r.state.kind], ['exit', 'ended']);
  await until(async () => (await h.rows()).length === 0, 2000, 'the close');
}));

// Invariant: a pause of the caller's own ends a wait after what the output tells, and before silence or the time limit.
test('paused stands after text, command, exit and untracked, and before quiet and timeout', async () => {
  for (const [what, options, cause, reason] of [
    ['nothing else', {}, () => {}, 'paused'],
    ['a wanted text too', { texts: ['READY'] }, (s) => s.print('READY'), 'text'],
    ['the shell ended too', {}, (s) => s.upstream.emit('message', Buffer.from('{"type":"exit","code":0,"signal":null}'), false), 'exit'],
    ['quiet and the time up too', { quietMs: 100, timeoutMs: 100 }, (s) => s.clock.advance(100), 'paused'],
  ]) {
    const s = setup();
    let paused = false;
    const w = s.wait({ ...options, paused: () => paused });
    paused = true;
    cause(s);
    s.session.setObservers([{ id: 'a', label: 'a', paused: true }]);
    assert.equal((await w.done).reason, reason, what);
    assert.deepEqual([s.clock.pending(), s.listeners()], [0, 0], what);
  }
});
