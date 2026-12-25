import { test } from 'node:test';
import assert from 'node:assert/strict';
import xtermHeadless from '@xterm/headless';
import { Session } from '../lib/session.js';
import { StubSocket, cellsOf, quietLog, until } from './helpers.mjs';

const QUERIES = {
  'primary attributes': '\x1b[c', 'secondary attributes': '\x1b[>c', status: '\x1b[5n', 'cursor position': '\x1b[6n',
  'private cursor position': '\x1b[?6n', 'private mode': '\x1b[?12$p', 'ANSI mode': '\x1b[4$p', 'status string': '\x1bP$qm\x1b\\',
};
const BACKGROUND = '\x1b]11;?\x1b\\';

function newSession() {
  const upstream = new StubSocket();
  const s = new Session({ id: 'id-1', project: 'alpha', worktree: null, upstream, cols: 40, rows: 10, log: quietLog });
  return { s, upstream, print: (text) => upstream.emit('message', Buffer.from(text), true), sent: () => upstream.binaryOut().toString('latin1') };
}

// A page: a terminal fed with what the client receives. An old page also sends its terminal's replies.
function page(s, { old }) {
  const client = new StubSocket();
  const term = new xtermHeadless.Terminal({ cols: 40, rows: 10, cursorBlink: true, allowProposedApi: true });
  if (old) term.onData((d) => { if (client.closed === null) client.emit('message', Buffer.from(d), true); });
  const send = client.send.bind(client);
  client.send = (data, opts, cb) => { if (typeof data !== 'string') term.write(data); send(data, opts, cb); };
  s.attach(client, { cols: 40, rows: 10, repliesByBackend: !old });
  return { client, term, attached: () => until(() => client.textOut().some((m) => m.type === 'hello'), 2000, 'hello') };
}
const settle = async (s, ...terms) => {
  await s.flush();
  for (const t of terms) await new Promise((r) => t.write('', r));
  await new Promise((r) => setImmediate(r));
};

// What a terminal alone answers to `text`.
async function alone(text) {
  const t = new xtermHeadless.Terminal({ cols: 40, rows: 10, cursorBlink: true, allowProposedApi: true });
  let out = '';
  t.onData((d) => { out += d; });
  await new Promise((r) => t.write(text, r));
  return out;
}

for (const [who, attach] of [['no page', null], ['a new page', { old: false }], ['an old page', { old: true }]]) {
  test(`with ${who}, every query gets exactly one reply`, async () => {
    for (const [name, query] of Object.entries(QUERIES)) {
      const { s, print, sent } = newSession();
      const p = attach && page(s, attach);
      await p?.attached();
      print(`ab${query}`);
      await settle(s, ...(p ? [p.term] : []));
      assert.equal(sent(), await alone(`ab${query}`), name);
      assert.notEqual(sent(), '', name);
      s.kill();
    }
  });
}

test('an old page that leaves in the middle of a query leaves the reply to the backend', async () => {
  const { s, print, sent } = newSession();
  const p = page(s, { old: true });
  await p.attached();
  print('\x1b[');
  p.client.close(1001);
  print('6n');
  await settle(s, p.term);
  assert.equal(sent(), '\x1b[1;1R');
  s.kill();
});

// Text, attributes, wrapping, characters of 2 to 4 bytes, a title, and queries in 7-bit and 8-bit form.
const EVERYTHING = 'ab\x1b[1;31mHELLO\x1b[0m—é漢😀\x1b]0;title\x07\x1b[6n\r\n\x1b[48;2;1;2;3mcd\x1b[?12$p\x1bP$qm\x1b\\e\x1b[3Cf\x1b[4;5Hg\x9b5n\x1b[4mh\x1b[cij';

test('a page that attaches at any byte shows what the mirror shows, and each query gets one reply', async () => {
  const bytes = Buffer.from(EVERYTHING);
  const whole = new xtermHeadless.Terminal({ cols: 40, rows: 10, cursorBlink: true, allowProposedApi: true });
  await new Promise((r) => whole.write(bytes, r));
  const replies = await alone(EVERYTHING);
  for (const old of [true, false]) {
    for (let at = 0; at <= bytes.length; at++) {
      const { s, upstream, sent } = newSession();
      upstream.emit('message', bytes.subarray(0, at), true);
      const p = page(s, { old });
      await p.attached();
      upstream.emit('message', bytes.subarray(at), true);
      await settle(s, p.term);
      const what = `old: ${old}, attached at ${at}`;
      assert.deepEqual(cellsOf(p.term), cellsOf(whole), what);
      const { text, cursor } = s.screen();
      assert.deepEqual([text, cursor], [['abHELLO—é漢😀', 'cde   f', '', '    ghij', '', '', '', '', '', ''].join('\n'), { row: 4, col: 9 }], what);
      assert.equal(sent(), replies, what);
      s.kill();
    }
  }
});

test('a page gets the cursor where it is, also when the text ends at the right edge', async () => {
  const full = 'x'.repeat(80);
  for (const move of ['', '\r', '\x1b[2;40H', '\x1b[2;39H', '\x1b[1;1H', '\x1b[5;7H', '\x1b[?6h']) {
    const { s, print } = newSession();
    print(`${full}${move}`);
    const p = page(s, { old: false });
    await p.attached();
    print('!');
    await settle(s, p.term);
    const { text, cursor } = s.screen();
    const b = p.term.buffer.active;
    assert.deepEqual({ row: b.cursorY + 1, col: Math.min(b.cursorX + 1, 40) }, cursor, JSON.stringify(move));
    assert.equal(Array.from({ length: 10 }, (_, y) => b.getLine(y).translateToString(true)).join('\n'), text, JSON.stringify(move));
    s.kill();
  }
});

test('a snapshot sent in several messages loses no character between them', async () => {
  // One to three bytes ahead shift every later character across the cuts.
  for (const ahead of ['', 'a', 'ab']) {
    const { s, print } = newSession();
    const text = `${ahead}${'—'.repeat(60_000)}`;
    print(text);
    const p = page(s, { old: false });
    await p.attached();
    await settle(s, p.term);
    const whole = new xtermHeadless.Terminal({ cols: 40, rows: 10, allowProposedApi: true });
    await new Promise((r) => whole.write(text, r));
    assert.ok(p.client.sent.filter((m) => m.binary).length > 1, 'one message only');
    // A lost character shifts all that follow it, and the cursor.
    assert.deepEqual(cellsOf(p.term), cellsOf(whole), JSON.stringify(ahead));
    s.kill();
  }
});

test('a query held for an old page that leaves before its snapshot is answered by the backend', async () => {
  const { s, print, sent } = newSession();
  const p = page(s, { old: true });
  print('\x1b[6n');
  p.client.close(1001);
  await settle(s, p.term);
  assert.equal(sent(), '\x1b[1;1R');
  s.kill();
});

test('a query printed while a page attaches gets one reply, from an old page and from a new one', async () => {
  for (const old of [true, false]) {
    const { s, print, sent } = newSession();
    const p = page(s, { old });
    print('\x1b[6n');
    await p.attached();
    await settle(s, p.term);
    assert.equal(sent(), '\x1b[1;1R', `old: ${old}`);
    s.kill();
  }
});

test('a query output by the old page\'s time is not answered again once a new page takes over', async () => {
  const { s, print, sent } = newSession();
  const first = page(s, { old: true });
  await first.attached();
  print('\x1b[6n');
  const second = page(s, { old: false });
  await second.attached();
  await settle(s, first.term, second.term);
  // The first page's own answer is dropped with its connection or arrived; the backend adds none.
  assert.equal(sent(), '');
  s.kill();
});

test('colour replies use the attached page\'s colours; an old page\'s output gets none from the backend', async () => {
  const { s, print, sent } = newSession();
  const p = page(s, { old: false });
  await p.attached();
  p.client.emit('message', Buffer.from(JSON.stringify({ type: 'colors', foreground: '#111111', background: '#abcdef', cursor: '#222222' })), false);
  print(BACKGROUND);
  await settle(s, p.term);
  assert.equal(sent(), '\x1b]11;rgb:abab/cdcd/efef\x1b\\');
  const old = page(s, { old: true });
  await old.attached();
  print(BACKGROUND);
  await settle(s, old.term);
  assert.equal(sent(), '\x1b]11;rgb:abab/cdcd/efef\x1b\\');
  s.kill();
});

test('a shell that ended gets no replies', async () => {
  const { s, upstream, print, sent } = newSession();
  print('\x1b[6n');
  upstream.emit('message', Buffer.from(JSON.stringify({ type: 'exit', code: 0 })), false);
  await settle(s);
  assert.equal(sent(), '');
});
