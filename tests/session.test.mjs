import { test } from 'node:test';
import assert from 'node:assert/strict';
import xtermHeadless from '@xterm/headless';
import {
  Session, SCROLLBACK_LINES, CLIENT_HIGH_WATER_BYTES, MIRROR_HIGH_WATER_BYTES, UPSTREAM_MAX_MESSAGE_BYTES, CLOSE_DETACHED, CLOSE_KILLED,
} from '../lib/session.js';
import { StubSocket, pressKeys, quietLog, until } from './helpers.mjs';

function newSession({ cols = 40, rows = 10, ...rest } = {}) {
  const upstream = new StubSocket();
  const s = new Session({ id: 'id-1', project: 'alpha', worktree: null, upstream, cols, rows, log: quietLog, ...rest });
  return { s, upstream };
}

const output = (upstream, text) => upstream.emit('message', Buffer.from(text), true);

// Feed what a client received into a fresh terminal, as the browser does.
async function replay(bytes, { cols = 40, rows = 10, scrollback = SCROLLBACK_LINES * 2 } = {}) {
  const t = new xtermHeadless.Terminal({ cols, rows, scrollback, allowProposedApi: true });
  await new Promise((r) => t.write(bytes, r));
  return t;
}
const lineText = (t, buf, i) => buf.getLine(i)?.translateToString(true) ?? '';

async function attached(s, opts = {}) {
  const client = new StubSocket();
  s.attach(client, { cols: 40, rows: 10, ...opts });
  await until(() => client.textOut().some((m) => m.type === 'hello'), 2000, 'hello');
  return client;
}

test('a reattach replays earlier output and restores an alternate-screen app to the alternate screen', async () => {
  const { s, upstream } = newSession();
  output(upstream, 'shell line one\r\nshell line two\r\n');
  output(upstream, '\x1b[?1049h\x1b[Hvim screen\x1b[?2004h');
  const first = await attached(s);
  first.close(1001);
  const second = await attached(s);
  await until(() => second.binaryOut().includes('vim screen'), 2000, 'replay');
  const t = await replay(second.binaryOut());
  assert.equal(t.buffer.active.type, 'alternate');
  assert.match(lineText(t, t.buffer.active, 0), /vim screen/);
  assert.equal(t.modes.bracketedPasteMode, true);
  assert.match(lineText(t, t.buffer.normal, 0), /shell line one/);
  s.kill();
});

test('output that arrives while a client attaches reaches it after the snapshot, in order', async () => {
  const { s, upstream } = newSession();
  output(upstream, 'before\r\n');
  const client = new StubSocket();
  s.attach(client, { cols: 40, rows: 10 });
  output(upstream, 'after\r\n');
  await until(() => client.binaryOut().includes('after'), 2000, 'live output');
  const text = client.binaryOut().toString('utf8');
  assert.ok(text.indexOf('before') < text.indexOf('after'));
  assert.equal(text.split('after').length - 1, 1, 'live bytes are not duplicated into the snapshot');
  s.kill();
});

test('the replayed scrollback stays bounded at SCROLLBACK_LINES', async () => {
  const { s, upstream } = newSession();
  const total = SCROLLBACK_LINES + 500;
  let chunk = '';
  for (let i = 0; i < total; i++) chunk += `line-${i}\r\n`;
  output(upstream, chunk);
  const client = await attached(s);
  await until(() => client.binaryOut().includes(`line-${total - 1}`), 5000, 'replay');
  const t = await replay(client.binaryOut());
  assert.ok(t.buffer.normal.length <= SCROLLBACK_LINES + 10, `${t.buffer.normal.length} lines`);
  assert.ok(!client.binaryOut().includes('line-0\r'), 'the oldest line was dropped');
  s.kill();
});

const idOf = (client) => client.textOut().find((m) => m.type === 'hello').connection;

test('a takeover detaches the client that had the shell', async () => {
  const { s } = newSession();
  const first = await attached(s);
  const second = await attached(s, { takeover: true });
  assert.ok(first.textOut().some((m) => m.type === 'detached'));
  assert.equal(first.closed, CLOSE_DETACHED);
  assert.equal(CLOSE_DETACHED, 4000);
  assert.equal(second.closed, null);
  s.kill();
});

test('input over 64 KiB reaches the upstream in chunks of at most 64 KiB, in order', async () => {
  const { s, upstream } = newSession();
  const client = await attached(s);
  const big = Buffer.alloc(UPSTREAM_MAX_MESSAGE_BYTES * 3 + 123);
  for (let i = 0; i < big.length; i++) big[i] = i % 251;
  client.emit('message', big, true);
  const chunks = upstream.sent.filter((m) => m.binary);
  assert.ok(chunks.length >= 4);
  assert.ok(chunks.every((c) => c.data.length <= UPSTREAM_MAX_MESSAGE_BYTES));
  assert.deepEqual(Buffer.concat(chunks.map((c) => c.data)), big);
  s.kill();
});

test('an invalid resize or any other text from the browser is never forwarded upstream', async () => {
  const { s, upstream } = newSession();
  const client = await attached(s);
  const before = upstream.sent.length;
  for (const m of [
    { type: 'resize', cols: 0, rows: 10 }, { type: 'resize', cols: 4097, rows: 10 }, { type: 'resize', cols: 1.5, rows: 10 },
    { type: 'resize', cols: '80', rows: 10 }, { type: 'resize', cols: 80 }, { type: 'kill' }, 'not json', 'null', '[]',
    { type: 'colors', foreground: '#000000', background: 'red', cursor: '#000000' },
  ]) {
    client.emit('message', Buffer.from(typeof m === 'string' ? m : JSON.stringify(m)), false);
  }
  assert.equal(upstream.sent.length, before);
  client.emit('message', Buffer.from(JSON.stringify({ type: 'resize', cols: 100, rows: 30 })), false);
  assert.deepEqual(upstream.textOut().at(-1), { type: 'resize', cols: 100, rows: 30 });
  s.kill();
});

test('a slow client pauses the upstream, which resumes once the client drains; nothing is dropped', async () => {
  const { s, upstream } = newSession();
  const client = await attached(s);
  client.autoFlush = false;
  const piece = 'y'.repeat(32 * 1024);
  let sent = 0;
  while (!upstream.paused) {
    output(upstream, piece);
    sent += piece.length;
    assert.ok(sent < CLIENT_HIGH_WATER_BYTES * 4, 'upstream was never paused');
  }
  assert.ok(sent >= CLIENT_HIGH_WATER_BYTES);
  client.flush();
  await until(() => !upstream.paused, 2000, 'resume');
  assert.equal(client.binaryOut().toString('utf8').split('y').length - 1 >= sent, true);
  s.kill();
});

test('a backed-up upstream pauses browser input until it drains', async () => {
  const { s, upstream } = newSession();
  const client = await attached(s);
  upstream.autoFlush = false;
  client.emit('message', Buffer.alloc(CLIENT_HIGH_WATER_BYTES + 1), true);
  assert.equal(client.paused, true);
  upstream.flush();
  await until(() => !client.paused, 2000, 'input resume');
  s.kill();
});

test('a killed session closes its client with 4001', async () => {
  const { s } = newSession();
  const client = await attached(s);
  s.kill();
  assert.equal(client.closed, CLOSE_KILLED);
  assert.equal(CLOSE_KILLED, 4001);
  assert.deepEqual(s.state, { kind: 'ended' });
});

test('hello tells the page who opened the shell, its name and its access', async () => {
  const { s } = newSession({ openedBy: 'agent', name: 'dev server' });
  const client = await attached(s);
  const { access, openedBy, name } = client.textOut().find((m) => m.type === 'hello');
  assert.deepEqual({ access, openedBy, name }, { access: 'type', openedBy: 'agent', name: 'dev server' });
  s.kill();
});

test('the attached page hears each access change once, and nothing when the level stays', async () => {
  const { s } = newSession();
  const client = await attached(s);
  s.setAccess('read');
  s.setAccess('read');
  s.setAccess('private');
  assert.deepEqual(client.textOut().filter((m) => m.type === 'access'), [{ type: 'access', access: 'read' }, { type: 'access', access: 'private' }]);
  s.kill();
});

const lineMessages = (client) => client.textOut().filter((m) => m.type === 'userLine');
const mark = (upstream, body) => output(upstream, `\x1b]7717;42;${body}\x07`);

// Invariant: the page's key message is what counts as a key, and bytes alone never do; only the bytes go on to the shell.
test('a key message counts as a key press, and input without one does not', async () => {
  const { s, upstream } = newSession({ reportsCommands: true });
  const client = await attached(s);
  mark(upstream, 'P;0;0');
  client.emit('message', Buffer.from('ls\r'), true);
  assert.deepEqual([s.userKeys, s.userTyping], [0, false]);
  const texts = upstream.textOut().length;
  pressKeys(client, 'x');
  assert.deepEqual([s.userKeys, s.userTyping], [1, true]);
  assert.equal(upstream.binaryOut().toString(), 'ls\rx');
  assert.equal(upstream.textOut().length, texts);
  s.kill();
});

// Invariant: a page learns on attach whether the user's typing keeps agents out, also typing through an earlier page.
test('hello says whether the user has typed at the prompt', async () => {
  const { s, upstream } = newSession({ reportsCommands: true });
  mark(upstream, 'P;0;0');
  const first = await attached(s);
  assert.equal(first.textOut().find((m) => m.type === 'hello').userLine, false);
  pressKeys(first, 'half');
  first.close(1001);
  const second = await attached(s);
  assert.equal(second.textOut().find((m) => m.type === 'hello').userLine, true);
  assert.deepEqual(lineMessages(second), []);
  s.kill();
});

// Invariant: one message per change, none while the value stays, and nothing of what was typed.
test('the attached page hears once when the user\'s typing starts and stops keeping agents out, as a yes/no only', async () => {
  const { s, upstream } = newSession({ reportsCommands: true });
  const client = await attached(s);
  mark(upstream, 'P;0;0');
  for (const text of ['s', 'ecret', '\r']) pressKeys(client, text);
  assert.deepEqual(lineMessages(client), [{ type: 'userLine', open: true }]);
  for (const body of ['C', 'E', 'P;0;0']) mark(upstream, body);
  pressKeys(client, '\x03');
  mark(upstream, 'P;130;0');
  assert.deepEqual(lineMessages(client), [true, false, true, false].map((open) => ({ type: 'userLine', open })));
  s.kill();
});

// Invariant: what an agent types neither starts nor ends the hold, so its half line never shows as the user's.
test('what an agent types does not count as the user\'s, with or without Enter', async () => {
  const { s, upstream } = newSession({ reportsCommands: true });
  const client = await attached(s);
  mark(upstream, 'P;0;0');
  for (const text of ['npm run', ' dev']) {
    s.type(Buffer.from(text));
    assert.equal(s.userTyping, false);
    assert.deepEqual(lineMessages(client), []);
  }
  const submitted = s.type(Buffer.from('\r'));
  assert.equal(upstream.binaryOut().toString(), 'npm run dev\r');
  assert.equal(s.commands.status(s.commands.recordAt(submitted)).untracked, null);
  assert.equal(s.userTyping, false);
  assert.deepEqual(lineMessages(client), []);

  pressKeys(client, 'half');
  s.type(Buffer.from('\r'));
  assert.equal(s.userTyping, true);
  assert.deepEqual(lineMessages(client), [{ type: 'userLine', open: true }]);
  s.kill();
});

test('a flush waiting when the session is killed still resolves', async () => {
  const { s, upstream } = newSession();
  output(upstream, 'x'.repeat(100_000));
  const flushed = s.flush();
  s.kill();
  await flushed;
  await s.flush();
});

test('output the mirror has not parsed yet pauses the upstream past MIRROR_HIGH_WATER_BYTES with no client, and resumes once parsed', async () => {
  const { s, upstream } = newSession();
  const piece = 'z'.repeat(64 * 1024);
  let sent = 0;
  while (!upstream.paused && sent <= MIRROR_HIGH_WATER_BYTES + piece.length) {
    output(upstream, piece);
    sent += piece.length;
  }
  assert.equal(upstream.paused, true, `not paused after ${sent} unparsed bytes`);
  assert.ok(sent >= MIRROR_HIGH_WATER_BYTES);
  await until(() => !upstream.paused, 10000, 'the mirror to catch up');
  s.kill();
});

test('a detached session still reads upstream output into its mirror', async () => {
  const { s, upstream } = newSession();
  const first = await attached(s);
  first.close(1001);
  output(upstream, 'while away\r\n');
  assert.equal(upstream.paused, false);
  const second = await attached(s);
  await until(() => second.binaryOut().includes('while away'), 2000, 'replay');
  s.kill();
});

test('the attached client hears every state change', async () => {
  const { s, upstream } = newSession();
  const client = await attached(s);
  upstream.emit('message', Buffer.from(JSON.stringify({ type: 'exit', code: null, signal: 'SIGHUP' })), false);
  upstream.close(1000);
  assert.deepEqual(client.textOut().at(-1), { type: 'state', state: { kind: 'exited', code: null, signal: 'SIGHUP' } });
});

// Invariant, one case per cell: who gets the shell, by who has it and what the newcomer names (docs/protocol.md → Session I/O).
for (const [has, sends, letIn] of [
  ['nobody', 'its last ID', true], ['nobody', 'no ID', true], ['nobody', 'a takeover', true],
  ['the same ID', 'its last ID', true], ['the same ID', 'a takeover', true],
  ['another', 'its last ID', false], ['another', 'no ID', false], ['another', 'a takeover', true],
]) {
  test(`${has === 'nobody' ? 'with nobody connected' : `with ${has} active`}, ${sends} is ${letIn ? 'let in' : 'refused'}`, async () => {
    const { s } = newSession();
    let active = await attached(s);
    const connection = idOf(active);
    if (has !== 'the same ID') active.close(1001);
    if (has === 'another') active = await attached(s);
    const options = { 'its last ID': { connection }, 'no ID': {}, 'a takeover': { connection, takeover: true } }[sends];
    const newcomer = new StubSocket();
    s.attach(newcomer, { cols: 40, rows: 10, ...options });
    await s.flush();
    assert.equal(newcomer.textOut().some((m) => m.type === 'hello'), letIn);
    assert.equal(newcomer.closed, letIn ? null : CLOSE_DETACHED);
    if (has !== 'nobody') assert.equal(active.closed, letIn ? CLOSE_DETACHED : null);
    s.kill();
  });
}

// Invariant: a refused client changes nothing, neither when refused nor by anything it does afterwards.
test('a refused client leaves the active one alone and gets only detached and 4000', async () => {
  const { s, upstream } = newSession({ reportsCommands: true });
  const active = await attached(s);
  mark(upstream, 'P;0;0');
  const toActive = active.sent.length;
  const toUpstream = upstream.sent.length;
  const refused = new StubSocket();
  s.attach(refused, { cols: 100, rows: 30 });
  refused.emit('message', Buffer.from(JSON.stringify({ type: 'resize', cols: 90, rows: 20 })), false);
  pressKeys(refused, 'x');
  refused.emit('error', new Error('broken'));
  refused.emit('close', 1006);
  await s.flush();
  assert.deepEqual(refused.textOut(), [{ type: 'detached' }]);
  assert.equal(refused.sent.length, 1);
  assert.equal(refused.closed, CLOSE_DETACHED);
  assert.equal(active.sent.length, toActive);
  assert.equal(active.closed, null);
  assert.equal(upstream.sent.length, toUpstream);
  assert.deepEqual([s.screen().rows, s.userKeys], [10, 0]);
  output(upstream, 'still\r\n');
  assert.ok(active.binaryOut().includes('still'));
  active.emit('message', Buffer.from('ls'), true);
  assert.equal(upstream.binaryOut().toString(), 'ls');
  s.kill();
});

// Invariant: an ID stays only for a reconnect that names it, so that after a takeover the two clients are told apart.
test('a reconnect keeps its connection ID; every other attach gets a new one', async () => {
  const { s } = newSession();
  const first = await attached(s);
  const id = idOf(first);
  first.close(1006);
  const again = await attached(s, { connection: id });
  assert.equal(idOf(again), id);
  const overlapping = await attached(s, { connection: id });
  assert.equal(idOf(overlapping), id);
  const taken = await attached(s, { connection: id, takeover: true });
  assert.notEqual(idOf(taken), id);
  const stale = new StubSocket();
  s.attach(stale, { cols: 40, rows: 10, connection: id });
  assert.equal(stale.closed, CLOSE_DETACHED);
  assert.equal(taken.closed, null);
  taken.close(1006);
  const fresh = await attached(s);
  assert.notEqual(idOf(fresh), idOf(taken));
  fresh.close(1006);
  const outdated = await attached(s, { connection: id });
  assert.ok(![id, idOf(fresh)].includes(idOf(outdated)));
  s.kill();
});

// Invariant: a refusal leaves the connection ID as it was: the refused ID stays refused, and the active client's own still gets in.
test('a refusal does not change the connection ID', async () => {
  const { s } = newSession();
  const first = await attached(s);
  const outdated = idOf(first);
  first.close(1006);
  const active = await attached(s);
  for (let i = 0; i < 2; i++) {
    const refused = new StubSocket();
    s.attach(refused, { cols: 40, rows: 10, connection: outdated });
    assert.equal(refused.closed, CLOSE_DETACHED);
  }
  const back = await attached(s, { connection: idOf(active) });
  assert.equal(idOf(back), idOf(active));
  s.kill();
});

// Invariant: nothing a replaced client sends reaches the shell.
test('what a client sends after a takeover replaced it does not reach the shell', async () => {
  const { s, upstream } = newSession({ reportsCommands: true });
  const replaced = await attached(s);
  mark(upstream, 'P;0;0');
  await attached(s, { takeover: true });
  const toUpstream = upstream.sent.length;
  pressKeys(replaced, 'x');
  replaced.emit('message', Buffer.from(JSON.stringify({ type: 'resize', cols: 90, rows: 20 })), false);
  await s.flush();
  assert.equal(upstream.sent.length, toUpstream);
  assert.deepEqual([s.screen().rows, s.userKeys], [10, 0]);
  s.kill();
});

// Invariant: the observers' hold is one more reason to pause: no resume while any reason remains.
test('the observer hold combines with the client and mirror reasons', async () => {
  const upstream = new StubSocket();
  const session = new Session({ id: 's', ordinal: 1, project: 'p', worktree: null, upstream, cols: 80, rows: 24, log: quietLog });
  const page = new StubSocket();
  page.autoFlush = false;
  session.attach(page, {});
  await session.flush();
  const paused = [{ id: 'a', label: 'a', paused: true }];
  const free = [{ id: 'a', label: 'a', paused: false }];
  session.setObservers(paused);
  assert.equal(upstream.paused, true);
  upstream.emit('message', Buffer.alloc(CLIENT_HIGH_WATER_BYTES, 'x'), true);
  session.setObservers(free);
  assert.equal(upstream.paused, true, 'the page is still behind');
  session.setObservers(paused);
  await session.flush();
  page.flush();
  await session.flush();
  assert.equal(upstream.paused, true, 'the observer still holds');
  session.setObservers([]);
  assert.equal(upstream.paused, false);
  assert.deepEqual(page.textOut().filter((m) => m.type === 'observers').map((m) => m.observers), [paused, free, paused, []]);
  session.kill();
});

// Invariant: a listener removed by a change nested in a round does not run in that round.
test('a listener removed during a round of changes is not called after', () => {
  const session = new Session({ id: 's', ordinal: 1, project: 'p', worktree: null, upstream: new StubSocket(), cols: 80, rows: 24, log: quietLog });
  const calls = [];
  let remove;
  session.onChange((what) => { if (what === 'access') session.setObservers([{ id: 'a', label: 'a', paused: false }]); });
  remove = session.onChange((what) => { calls.push(what); if (what === 'observers') remove(); });
  session.setAccess('read');
  assert.deepEqual(calls, ['observers']);
  session.kill();
});
