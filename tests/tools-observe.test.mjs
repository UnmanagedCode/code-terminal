// `observe_shell`, `read_shell`'s `until` and `mode`, and what a pause does to
// `type_shell` and `wait_shell`, over the tool endpoint.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import { createMcpRoute } from '../lib/mcpRoute.js';
import { RECENT_MAX_CHARS, VIEW_MAX_CHARS } from '../lib/toolViews.js';
import { attach, callTool, quietLog, toolHarness, until } from './helpers.mjs';
import { readSeen, rig } from './observerRig.mjs';

const MARKS = (body) => `\x1b]7717;42;${body}\x07`;
const withTools = (options, fn) => async () => {
  const h = await toolHarness(options);
  try { await fn(h); } finally { await h.close(); }
};
const observers = async (h, shell) => (await h.rows()).find((r) => r.id === shell).observers;
const paused = async (h, shell) => (await observers(h, shell)).map((o) => o.paused);
const textOf = async (h, session, tool, args) => (await callTool(h.plugin.port, session, tool, args, { format: 'text' }));
const lines = (n) => Array.from({ length: n }, (_, i) => `n${i}`.padEnd(9, '.') + '\n').join('');

test('observing needs read access and the shell in reach, and works in plan mode', withTools({}, async (h) => {
  const s = await h.openAsUser();
  assert.equal((await h.use('main', 'observe_shell', { shell: s.shell, wake: 'output' })).code, 'SHELL_PRIVATE');
  await h.setAccess(s.shell, 'read');
  assert.equal((await h.use('feat', 'observe_shell', { shell: s.shell, wake: 'output' })).code, 'SHELL_UNKNOWN');
  const r = await h.use('planner', 'observe_shell', { shell: s.shell, wake: 'output' });
  assert.deepEqual(r, { shell: s.shell, link: `http://cc.internal/#plugin/code-terminal/?project=alpha&shell=${s.shell}`, observing: true, wake: 'output', quietMs: 5000, position: 0 });
  assert.deepEqual(await observers(h, s.shell), [{ id: 'planner', label: 'planner', paused: false }]);
  assert.match((await h.use('planner', 'type_shell', { shell: s.shell, text: 'x' })).error, /list_shells, read_shell, wait_shell and observe_shell work/);
}));

test('observe_shell: its refusals, its views and stopping', withTools({}, async (h) => {
  const s = await h.openAs('main');
  const shell = s.shell;
  assert.deepEqual(await h.use('main', 'observe_shell', { shell }), {
    error: 'this shell cannot report finished commands: observe it with wake: "output"', code: 'COMMANDS_UNSUPPORTED', details: (await h.use('main', 'observe_shell', { shell })).details,
  });
  for (const args of [{ wake: 'both' }, { wake: 1 }, { stop: 'yes' }, { quietMs: 500 }, { wake: 'commands', quietMs: 500 }, { wake: 'output', quietMs: 99 },
    { wake: 'output', quietMs: 60_001 }, { stop: true, wake: 'output' }, { stop: true, quietMs: 500 }, { since: 0 }]) {
    assert.equal((await h.use('main', 'observe_shell', { shell, ...args })).code, 'INVALID_ARGUMENT', JSON.stringify(args));
  }
  assert.deepEqual(await observers(h, shell), []);
  assert.equal((await textOf(h, 'main', 'observe_shell', { shell, wake: 'output', quietMs: 700 })).text, `Observing ${shell}: new output after 700 ms of silence, from position 0.`);
  assert.equal((await textOf(h, 'main', 'observe_shell', { shell, stop: true })).text, `No longer observing ${shell}.`);
  assert.deepEqual(await observers(h, shell), []);
  assert.equal((await textOf(h, 'main', 'observe_shell', { shell, stop: true })).text, `No longer observing ${shell}.`, 'also when not observing');

  s.term.ws.send(JSON.stringify({ type: 'exit', code: 0, signal: null }));
  await until(async () => (await h.rows()).find((r) => r.id === shell).state.kind === 'exited');
  assert.equal((await h.use('main', 'observe_shell', { shell, wake: 'output' })).code, 'SHELL_NOT_RUNNING');
  assert.equal((await h.use('main', 'observe_shell', { shell, stop: true })).observing, false);
}));

test('a shell still starting is accepted for commands', withTools({ argv: ['bash'] }, async (h) => {
  const s = await h.openAs('main');
  assert.equal((await textOf(h, 'main', 'observe_shell', { shell: s.shell })).text, `Observing ${s.shell}: each finished command, from position 0.`);
}));

test('read_shell: until and mode, and their refusals', withTools({}, async (h) => {
  const s = await h.openAs('main');
  const shell = s.shell;
  await h.print(s, 'abcdefghij');
  const read = (args) => h.use('main', 'read_shell', { shell, ...args });
  for (const args of [{ until: 5 }, { since: 6, until: 5 }, { since: 0, until: -1 }, { since: 0, mode: 'drop' }, { mode: 'skip', since: 0 }, { mode: 'skip', lines: 1 }, { until: 5, lines: 1 }]) {
    assert.equal((await read(args)).code, 'INVALID_ARGUMENT', JSON.stringify(args));
  }
  const piece = await read({ since: 2, until: 5 });
  assert.deepEqual([piece.text, piece.from, piece.position, piece.end, piece.observing, piece.skipped], ['cde', 2, 5, 10, false, null]);
  assert.equal((await read({ since: 2, until: 999 })).position, 10, 'past the end is the end');
  assert.match((await textOf(h, 'main', 'read_shell', { shell, since: 0, until: 4 })).text, /^Output of [0-9a-f]+, running, position 4, output ends at 10\n---\nabcd$/);
  const skipped = await read({ mode: 'skip', until: 4 });
  assert.deepEqual([skipped.view, skipped.text, skipped.from, skipped.position, skipped.end, skipped.skipped], ['output', '', 4, 4, 10, 0]);
  assert.equal((await textOf(h, 'main', 'read_shell', { shell, mode: 'skip' })).text, `Skipped 0 characters of ${shell}, running, position 10.`);
  assert.equal((await read({ since: 0, mode: 'peek' })).text, 'abcdefghij');
}));

// Invariant: reading consumes only for the observer, and only what it was returned.
test('consume, peek and skip move the buffer as they say; a non-observer moves nothing', withTools({ observedMaxChars: 100 }, async (h) => {
  const s = await h.openAs('main');
  const shell = s.shell;
  await h.use('main', 'observe_shell', { shell, wake: 'output' });
  await h.print(s, lines(20));
  await until(async () => (await paused(h, shell))[0]);
  const read = (session, args) => h.use(session, 'read_shell', { shell, ...args });
  for (const args of [{ since: 0 }, { since: 0, mode: 'peek' }, { mode: 'skip' }]) assert.equal((await read('boss', args)).observing, false);
  await read('main', { since: 0, mode: 'peek' });
  assert.deepEqual(await paused(h, shell), [true]);
  assert.match((await textOf(h, 'main', 'read_shell', { shell, since: 0, mode: 'peek' })).text, /, observed by you\n/);
  assert.equal((await read('main', { since: 0, until: 150 })).observing, true);
  assert.deepEqual(await paused(h, shell), [true], 'in part is not all');
  const skipped = await read('main', { mode: 'skip' });
  assert.equal(skipped.skipped, 50);
  assert.deepEqual(await paused(h, shell), [false]);
}));

test('pieces over a range give every character once', withTools({ observedMaxChars: 100 }, async (h) => {
  const s = await h.openAs('main');
  await h.use('main', 'observe_shell', { shell: s.shell, wake: 'output' });
  const all = lines(3000);
  await h.print(s, all);
  await until(async () => (await h.use('boss', 'list_shells')).shells[0].position === all.length);
  let since = 0;
  let text = '';
  do {
    const r = await h.use('main', 'read_shell', { shell: s.shell, since, until: since + 7000 });
    text += r.text;
    since = r.position;
  } while (since < all.length);
  assert.equal(text, all);
  assert.deepEqual(await paused(h, s.shell), [false]);
}));

// Invariant: a shortened view consumes what it shows, never what it left out.
test('the text view consumes only what it shows', withTools({ observedMaxChars: 100 }, async (h) => {
  const s = await h.openAs('main');
  const shell = s.shell;
  await h.use('main', 'observe_shell', { shell, wake: 'output' });
  await h.print(s, lines(3000));
  await until(async () => (await h.use('boss', 'list_shells')).shells[0].position === 30_000);
  const { text } = await textOf(h, 'main', 'read_shell', { shell, since: 0 });
  assert.match(text, new RegExp(`\\[${30_000 - VIEW_MAX_CHARS} earlier characters left out`));
  assert.deepEqual(await paused(h, shell), [true]);
  assert.equal((await h.use('main', 'read_shell', { shell, since: 0, until: 30_000 - VIEW_MAX_CHARS })).position, 14_000);
  assert.deepEqual(await paused(h, shell), [false], 'with the rest, everything was consumed');
}));

// Invariant: an observer's own calls end as paused with the positions waiting; another's do not.
test('type_shell and wait_shell return paused to the observer whose buffer is full', withTools({ observedMaxChars: 100 }, async (h) => {
  const s = await h.openAs('main');
  const shell = s.shell;
  await h.use('main', 'observe_shell', { shell, wake: 'output' });
  await h.print(s, lines(20));
  await until(async () => (await paused(h, shell))[0]);
  const other = await h.use('boss', 'wait_shell', { shell, quietMs: 100 });
  assert.deepEqual([other.reason, other.held], ['quiet', null]);
  const { text } = await textOf(h, 'main', 'wait_shell', { shell, timeoutMs: 60_000 });
  assert.match(text, /^Your read buffer for this shell is full: positions 0 to 200 are waiting to be consumed\. The terminal is paused until then\. /);
  const typed = await h.use('main', 'type_shell', { shell, steps: [{ text: 'a' }, { text: 'b' }] });
  assert.deepEqual([typed.sent, typed.unsent, typed.reason, typed.held, h.typed(s.term)], [1, 1, 'paused', { from: 0, to: 200 }, 'a']);
}));

// Invariant: an own call that returned a command's exit code leaves nothing of it to report.
test('a command an own type_shell returned is not sent again', withTools({ argv: ['bash'] }, async (h) => {
  const s = await h.openAs('main');
  const shell = s.shell;
  await h.print(s, `${MARKS('P;0;0')}$ `);
  await h.use('main', 'observe_shell', { shell });
  const call = h.use('main', 'type_shell', { shell, text: 'x\n' });
  await until(() => h.typed(s.term) === 'x\r');
  s.term.ws.send(Buffer.from(`${MARKS('C')}out\n${MARKS('E')}${MARKS('P;0;0')}$ `));
  assert.equal((await call).reason, 'command');
  h.fake.instances.find((r) => r.sessionId === 'main').status = 'idle';
  h.fake.hint();
  // The next command is the news; the one already returned is not in it.
  s.term.ws.send(Buffer.from(`${MARKS('C')}later\n${MARKS('E')}${MARKS('P;1;0')}$ `));
  await until(() => h.fake.sends.length === 1);
  assert.match(h.fake.sends[0].text, /1 command finished\.\nExit code 1, /);
  assert.equal(h.fake.sends[0].sessionId, 'main');
}));

// Invariant: after a full-screen program died, the tools give the output, not the screen it left.
test('results give output again once a prompt shows on an abandoned screen', withTools({ argv: ['bash'] }, async (h) => {
  const s = await h.openAs('main');
  const shell = s.shell;
  await h.print(s, `${MARKS('P;0;0')}$ ${MARKS('C')}\x1b[?1049hjunk${MARKS('E')}${MARKS('P;137;0')}$ `);
  await h.print(s, `${MARKS('C')}3 tests failed\n${MARKS('E')}${MARKS('P;1;0')}$ `);
  const read = await h.use('main', 'read_shell', { shell });
  assert.equal(read.fullScreen, false);
  const waited = await h.use('main', 'wait_shell', { shell, since: 0, quietMs: 100 });
  assert.deepEqual([waited.view, waited.fullScreen], ['output', false]);
  assert.match(waited.text, /3 tests failed/);
}));

// Invariant: the line a `type_shell` typed to open a full-screen program is no news to its caller.
test('an editor opened by type_shell does not report its own typed line', withTools({ argv: ['bash'] }, async (h) => {
  const s = await h.openAs('main');
  const shell = s.shell;
  await h.use('main', 'observe_shell', { shell, wake: 'output', quietMs: 100 });
  const call = h.use('main', 'type_shell', { shell, text: 'vim notes\n', quietMs: 100 });
  await until(() => h.typed(s.term) === 'vim notes\r');
  s.term.ws.send(Buffer.from('vim notes\r\n\x1b[?1049heditor'), { binary: true });
  assert.equal((await call).view, 'screen');
  h.fake.instances.find((r) => r.sessionId === 'main').status = 'idle';
  h.fake.hint();
  s.term.ws.send(Buffer.from(' saved'), { binary: true });
  await until(() => h.fake.sends.length === 1);
  assert.match(h.fake.sends[0].text, /: a full-screen program has new output at positions \d+ to \d+\. That reads as fragments: read_shell without since returns its screen while it shows\.$/);
  assert.doesNotMatch(h.fake.sends[0].text, /New output before it/);
}));

// Invariant: an answer cc no longer waits for consumes nothing.
test('a hang-up consumes nothing', async () => {
  let answer;
  const delivered = [];
  const tools = { call: () => new Promise((resolve) => { answer = () => resolve({ result: { shells: [] }, seen: { view: 'output', from: 0, position: 1 } }); }) };
  const app = express();
  const server = http.createServer(app);
  app.use('/api/mcp', createMcpRoute({ tools, observers: { delivered: (...a) => delivered.push(a) }, listenPort: () => server.address().port, log: quietLog }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const connections = () => new Promise((r) => server.getConnections((_e, n) => r(n)));
  try {
    const { port } = server.address();
    const hangup = new AbortController();
    const gone = assert.rejects(callTool(port, 'main', 'list_shells', {}, { signal: hangup.signal }));
    await until(() => answer);
    hangup.abort();
    await gone;
    await until(async () => (await connections()) === 0);
    answer();
    answer = null;
    const kept = callTool(port, 'main', 'list_shells');
    await until(() => answer);
    answer();
    await kept;
    assert.equal(delivered.length, 1, 'only the answer that reached cc');
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

// Invariant: a read says what still holds the terminal for its caller after it, and nothing once nothing does.
test('read_shell says what is still held after it', withTools({ observedMaxChars: 100 }, async (h) => {
  const s = await h.openAs('main');
  const shell = s.shell;
  await h.use('main', 'observe_shell', { shell, wake: 'output' });
  s.term.ws.send(Buffer.from(lines(20)), { binary: true });
  await until(async () => (await paused(h, shell))[0] === true);
  // A screen consumes nothing, so everything is still held.
  const screen = await h.use('main', 'read_shell', { shell });
  assert.deepEqual(screen.held, { from: 0, to: 200 });
  assert.equal((await textOf(h, 'main', 'read_shell', { shell })).text.split('\n')[1], 'Positions 0 to 200 are still waiting to be consumed.');
  assert.deepEqual((await h.use('main', 'read_shell', { shell, since: 0, until: 50 })).held, { from: 50, to: 200 });
  assert.equal((await h.use('boss', 'read_shell', { shell })).held, null, 'not the one it is held for');
  assert.equal((await h.use('main', 'read_shell', { shell, since: 50 })).held, null);
  assert.doesNotMatch((await textOf(h, 'main', 'read_shell', { shell })).text, /waiting to be consumed/);
}));

// Invariant: a call cc hangs up while its answer waits for the session listing consumes nothing.
test('a hang-up during the session listing consumes nothing', async () => {
  const r = rig();
  const s = r.shell('s1', { marks: false });
  r.observe(s);
  await s.print('abc\n');
  let release;
  const listing = r.listing;
  r.listing = () => new Promise((done) => { release = () => done(listing()); });
  const seen = readSeen(s, { from: 0, position: s.end });
  const tools = { call: async () => ({ result: { shells: [] }, seen }) };
  const app = express();
  const server = http.createServer(app);
  app.use('/api/mcp', createMcpRoute({ tools, observers: r.observers, listenPort: () => server.address().port, log: quietLog }));
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const connections = () => new Promise((done) => server.getConnections((_e, n) => done(n)));
  try {
    const hangup = new AbortController();
    const gone = assert.rejects(callTool(server.address().port, 'obs', 'list_shells', {}, { signal: hangup.signal }));
    await until(() => release);
    hangup.abort();
    await gone;
    await until(async () => (await connections()) === 0);
    release();
    await r.settle();
    assert.equal(r.observers.held('obs', 's1').from, 0);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

// Invariant: a screen the text view cuts consumes nothing; a whole screen of a full-screen program consumes it and lifts the pause.
test('a cut screen is not consumed, a whole full-screen one is', withTools({ observedMaxChars: 100 }, async (h) => {
  // Rows that all differ, so the view cannot shorten them.
  const rowsOf = (n, width) => Array.from({ length: n }, (_, i) => `${i}`.padEnd(width, '.')).join('\r\n');
  for (const [name, size, text, whole] of [
    ['cut', { cols: 300, rows: 70 }, rowsOf(69, 299), false],
    ['whole', { cols: 80, rows: 24 }, rowsOf(20, 40), true],
  ]) {
    const s = await h.openAs('main', { name });
    const shell = s.shell;
    const page = await attach(h.plugin.port, shell, size);
    await h.use('main', 'observe_shell', { shell, wake: 'output' });
    s.term.ws.send(Buffer.from(`\x1b[?1049h${text}`), { binary: true });
    await until(async () => (await paused(h, shell))[0] === true);
    const { text: view } = await textOf(h, 'main', 'read_shell', { shell });
    assert.equal(/earlier characters left out/.test(view), !whole, name);
    assert.deepEqual(await paused(h, shell), [!whole], name);
    page.ws.close();
  }
}));

// Invariant: of a command's output the view cut, exactly the shown tail is consumed, at that command's positions.
test('a cut command output consumes exactly the part shown', withTools({ argv: ['bash'], observedMaxChars: 100 }, async (h) => {
  const s = await h.openAs('main');
  const shell = s.shell;
  await h.print(s, `${MARKS('P;0;0')}$ `);
  await h.use('main', 'observe_shell', { shell });
  const call = textOf(h, 'main', 'type_shell', { shell, text: 'x\n' });
  await until(() => h.typed(s.term) === 'x\r');
  s.term.ws.send(Buffer.from(`${MARKS('C')}${lines(600)}${MARKS('E')}${MARKS('P;0;0')}$ `));
  assert.match((await call).text, /earlier characters left out/);
  // The command's output is [2, 6002); the view shows its last RECENT_MAX_CHARS.
  const to = 2 + 6000;
  const held = async (since, until) => (await h.use('main', 'read_shell', { shell, since, until })).held?.from;
  assert.equal(await held(0, to - RECENT_MAX_CHARS - 1), to - RECENT_MAX_CHARS - 1, 'the character before the shown part is not consumed');
  assert.equal(await held(to - RECENT_MAX_CHARS - 1, to - RECENT_MAX_CHARS), to, 'the shown part was, up to the command\'s end and no further');
}));

test('waiting for a command after a killed full-screen program treats the shell as not full-screen', withTools({ argv: ['bash'] }, async (h) => {
  const s = await h.openAs('main');
  const shell = s.shell;
  await h.print(s, `${MARKS('P;0;0')}$ ${MARKS('C')}\x1b[?1049hjunk${MARKS('E')}${MARKS('P;137;0')}$ `);
  const call = h.use('main', 'type_shell', { shell, text: 'x\n', quietMs: 100 });
  await until(() => h.typed(s.term) === 'x\r');
  s.term.ws.send(Buffer.from(`${MARKS('C')}working\n`));
  const typed = await call;
  assert.deepEqual([typed.untracked, typed.running], [null, true]);
  const waited = await h.use('main', 'wait_shell', { shell, command: true, since: typed.since, timeoutMs: 200 });
  assert.deepEqual([waited.reason, waited.untracked], ['timeout', null]);
}));
