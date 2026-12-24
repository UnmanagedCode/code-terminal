import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Session } from '../lib/session.js';
import { waitForShell } from '../lib/shellWait.js';
import { createTools } from '../lib/tools.js';
import { StubSocket, callTool, quietLog, toolHarness, until } from './helpers.mjs';

// A clock whose timers fire only when the test advances it.
function fakeClock() {
  let t = 0;
  const timers = new Map();
  let id = 0;
  return {
    now: () => t,
    setTimeout: (fn, ms) => { timers.set(++id, { fn, at: t + ms }); return id; },
    clearTimeout: (k) => timers.delete(k),
    pending: () => timers.size,
    advance(ms) {
      const end = t + ms;
      for (;;) {
        const due = [...timers].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        t = due[1].at;
        due[1].fn();
      }
      t = end;
    },
  };
}

function setup() {
  const upstream = new StubSocket();
  const clock = fakeClock();
  const session = new Session({ id: 'id-1', project: 'alpha', worktree: null, upstream, cols: 40, rows: 10, log: quietLog, openedBy: 'agent', now: clock.now });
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
    output: 'server READY on 80\nlater', position: 28, missed: false,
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

// `wait_shell` on the fake clock. `lookup` runs while cc is asked about the caller.
function toolWait({ session, clock }, args, lookup = () => {}) {
  const callers = async () => { await Promise.resolve(); lookup(); return { conductor: true, planMode: false }; };
  const w = { settled: false };
  w.done = createTools({ manager: { get: () => session }, callers, clock }).call('wait_shell', { shell: 'id-1', ...args }, 'main').finally(() => { w.settled = true; });
  return w;
}
const turns = () => new Promise((r) => setTimeout(r, 5));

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
  await turns();
  printing.clock.advance(149);
  await turns();
  assert.equal(w.settled, false);
  printing.clock.advance(1);
  assert.deepEqual([(await w.done).reason, printing.clock.now()], ['quiet', 300]);
});

test('quiet time never starts before the call', async () => {
  const t = setup();
  t.print('old');
  t.clock.advance(5000);
  const w = toolWait(t, { quietMs: 200 });
  await turns();
  t.clock.advance(199);
  await turns();
  assert.equal(w.settled, false);
  t.clock.advance(1);
  assert.equal((await w.done).reason, 'quiet');
});

test('alreadyOnScreen describes the screen at the call, not output that came just after it', async () => {
  const before = setup();
  before.print('READY');
  const seen = toolWait(before, { text: ['READY'], timeoutMs: 10 });
  before.print('\x1b[2J');
  await turns();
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

const withTools = (fn) => async () => {
  const h = await toolHarness();
  try { await fn(h); } finally { await h.close(); }
};

test('waiting from the position type_shell returned catches output printed in between', withTools(async (h) => {
  const s = await h.openAs('main');
  await h.print(s, 'READY old\r\n');
  const { position } = await h.use('main', 'type_shell', { shell: s.shell, text: 'go\n' });
  await h.print(s, 'READY new\r\n');
  const r = await h.use('main', 'wait_shell', { shell: s.shell, text: ['READY'], since: position, timeoutMs: 2000 });
  assert.deepEqual([r.reason, r.match.line, r.match.beforeCall, r.output], ['text', 'READY new', true, 'READY new\n']);
}));

test('a text on the screen before the call is reported as such, never as a match', withTools(async (h) => {
  const s = await h.openAs('main');
  await h.print(s, `${'w'.repeat(118)}READY\r\n`);
  const r = await h.use('main', 'wait_shell', { shell: s.shell, text: ['READY'], timeoutMs: 20 });
  assert.deepEqual([r.reason, r.match, r.alreadyOnScreen, r.output], ['timeout', null, true, ''], 'the text wraps at the 120th column');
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
