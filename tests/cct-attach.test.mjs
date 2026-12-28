// An attach of `client/cct.py`, seen from both ends: what the user's terminal
// shows and is left with, and what reaches the program and the backend.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { WebSocketServer } from 'ws';
import { DETACH, cctHarness, newTerminal, openCct } from './cctTerminal.mjs';
import { api, attach, cellsOf, until } from './helpers.mjs';

const OPTS = { timeout: 60_000 };
const MB = 1024 * 1024;
const PROMPT = '\x1b]7717;42;P;0;0\x07$ ';
let h;
before(async () => { h = await cctHarness({ argv: ['bash'] }); });
after(async () => { await h.closeAll(); });

const pause = (ms) => new Promise((r) => { setTimeout(r, ms); });
const written = (term, data) => new Promise((r) => { term.write(data, r); });
const typedWhole = (term, text) => until(() => h.typed(term) === text, 10_000, `${JSON.stringify(text)} in ${JSON.stringify(h.typed(term).slice(-300))}`);
const stateOf = async (id) => (await h.rows()).find((r) => r.id === id)?.state;
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// A client attached to a stand-in for cc with one shell `s`, whose upgrades `onUpgrade(req, socket, head)` answers.
async function attachToStub(onUpgrade, opts) {
  const server = http.createServer((_req, res) => res.end('{"sessions": [{"id": "s"}]}'));
  server.on('upgrade', onUpgrade);
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  const t = openCct(['attach', '--endpoint', `http://127.0.0.1:${server.address().port}`, 's'], opts);
  return { t, close: () => { t.close(); server.closeAllConnections(); server.close(); } };
}
// The same, where `talk(ws)` is the backend's side of the WebSocket.
function attachToWs(talk) {
  const wss = new WebSocketServer({ noServer: true });
  return attachToStub((req, socket, head) => wss.handleUpgrade(req, socket, head, talk));
}
// The same, where the backend answers the client's Close only when `answer(code)` is called; `closing` resolves once it came.
async function attachToSilent(opts) {
  let answer;
  let closing;
  const came = new Promise((r) => { closing = r; });
  const s = await attachToStub((_req, socket) => {
    const hello = JSON.stringify({ type: 'hello', state: { kind: 'running' } });
    socket.on('error', () => {});
    socket.write(`HTTP/1.1 101 Switching Protocols\r\n\r\n\x81${String.fromCharCode(hello.length)}${hello}`, 'latin1');
    let got = Buffer.alloc(0);
    // Its Close is its last frame: two bytes of header, four of mask and two of code.
    socket.on('data', (d) => { got = Buffer.concat([got, d]); if (got.length >= 8 && got.at(-8) === 0x88) closing(); });
    answer = (code) => socket.write(Buffer.from([0x88, 2, code >> 8, code & 0xff]));
  }, opts);
  await s.t.shows('\x1b[J');
  return { ...s, closing: came, answer: (code) => answer(code) };
}

// The terminal's last lines, as many as `reference` has, show the same cells, with the cursor on the same one.
async function showsLike(t, output) {
  const reference = newTerminal(t.term.cols, t.term.rows);
  await written(reference, output);
  await t.drawn();
  const want = cellsOf(reference);
  const got = cellsOf(t.term);
  assert.deepEqual(got.rows.slice(-want.rows.length), want.rows);
  assert.deepEqual([got.cursor.slice(0, 2), got.buffer], [want.cursor.slice(0, 2), want.buffer]);
}

describe('the screen', { concurrency: 4 }, () => {
  test('an attach replays screen and scrollback in colour, below the text the user had, and goes on live', OPTS, async () => {
    const lines = Array.from({ length: 200 }, (_, i) => `\x1b[3${i % 8};1mline ${i + 1}\x1b[0m — é漢\r\n`).join('');
    const { t, print } = await h.attached({ before: lines });
    await showsLike(t, `${lines}ready`);
    const all = t.text();
    assert.match(all, /^pid \d+\n[^]*\nline 1 —/m);
    print('\r\n\x1b[4mlive\x1b[0m!');
    await t.shows('!');
    await showsLike(t, `${lines}ready\r\n\x1b[4mlive\x1b[0m!`);
  });

  test('a full-screen program shows, and leaving it brings the text before it back', OPTS, async () => {
    const { t, print } = await h.attached({ before: 'before\r\n\x1b[?1049h\x1b[2J\x1b[5;5Hprogram ' });
    await t.drawn();
    assert.equal(t.term.buffer.active.type, 'alternate');
    assert.match(t.text(), /^ {4}program ready$/m);
    print('\x1b[?1049lafter');
    await t.shows('after');
    await t.drawn();
    assert.equal(t.term.buffer.active.type, 'normal');
    assert.match(t.text(), /^before\nafter$/m);
  });

  test("the program gets the terminal's size, and every change of it", OPTS, async () => {
    const { t, term } = await h.attached({ cols: 90, rows: 20 });
    assert.deepEqual(term.control.at(-1), { type: 'resize', cols: 90, rows: 20 });
    execFileSync('stty', ['-F', t.tty, 'cols', '100', 'rows', '30']);
    // `stty` sets one after the other.
    await until(() => term.control.at(-1).cols === 100 && term.control.at(-1).rows === 30, 10_000, 'the resize');
    assert.deepEqual(term.control.at(-1), { type: 'resize', cols: 100, rows: 30 });
  });
});

describe('input', { concurrency: 4 }, () => {
  test('control keys, text and a bracketed paste arrive as typed', OPTS, async () => {
    const { t, term, print } = await h.attached();
    print('\x1b[?2004h!');
    await t.shows('!');
    await t.drawn();
    t.type('\x03\x1a\x1c\x04é漢\r\n');
    t.term.input('typed');
    assert.equal(t.term.modes.bracketedPasteMode, true);
    t.type('\x1b[200~a\rb\x1b[201~');
    await typedWhole(term, '\x03\x1a\x1c\x04é漢\r\ntyped\x1b[200~a\rb\x1b[201~');
  });

  // Invariant: large input and output that meet neither stall nor lose a byte.
  test('3 MB pasted into a program that echoes arrive whole both ways', OPTS, async () => {
    const { t, term } = await h.attached();
    term.ws.on('message', (data, isBinary) => { if (isBinary) term.ws.send(data); });
    const line = `${'0123456789'.repeat(6)}abc\n`;
    const paste = line.repeat((3 * MB) / line.length);
    const from = t.size;
    t.type(paste);
    await until(() => t.size - from >= paste.length, 40_000, 'the echo');
    assert.ok(h.typed(term) === paste, 'the program got other bytes');
    assert.ok(t.raw.slice(from) === paste, 'the terminal got other bytes');
  });
});

// Every query of a program that some terminal answers.
const QUERIES = {
  DA1: '\x1b[c', DA2: '\x1b[>c', DA3: '\x1b[=c', CPR: '\x1b[6n', 'private CPR': '\x1b[?6n', DSR: '\x1b[5n', 'colour scheme': '\x1b[?996n',
  'private DECRQM': '\x1b[?2004$p', 'ANSI DECRQM': '\x1b[4$p', DECRQSS: '\x1bP$qm\x1b\\', XTVERSION: '\x1b[>0q', 'kitty keyboard': '\x1b[?u',
  'kitty keyboard on': '\x1b[>1u', modifyOtherKeys: '\x1b[>4;2m', 'modifyOtherKeys query': '\x1b[?4m', 'window size': '\x1b[14t', 'cell size': '\x1b[16t', 'text size': '\x1b[18t',
  title: '\x1b[21t', XTGETTCAP: '\x1bP+q544e\x1b\\', DECID: '\x1bZ', ENQ: '\x05', DECREQTPARM: '\x1b[x', 'kitty graphics': '\x1b_Gi=1,a=q;AAAA\x1b\\',
  clipboard: '\x1b]52;c;?\x07', 'C1 DA1': '\u009bc', 'C1 DECRQSS': '\u0090$qm\u009c', 'a control character inside': '\x1b[\r6n',
};
const COLOUR_QUERIES = { 'palette colour': '\x1b]4;1;?\x07', background: '\x1b]11;?\x1b\\', 'three colours': '\x1b]10;?;?;?\x07', 'C1 colour': '\u009d11;?\u009c' };

describe('queries of programs', { concurrency: 4 }, () => {
  // What xterm answers to `output` alone; the backend's mirror is one.
  const answers = async (output) => {
    const reference = newTerminal();
    let sent = '';
    reference.onData((d) => { sent += d; });
    await written(reference, output);
    return sent;
  };
  const output = Object.values(QUERIES).map((q, i) => `<${i}${q}>`).join('');

  test('the backend answers each as if alone, and the terminal gets none', OPTS, async () => {
    const { t, term, print } = await h.attached();
    print(`\r\x1b[2J\x1b[H${output}`);
    const last = Object.keys(QUERIES).length - 1;
    await t.shows(`<${last}`);
    await t.shows(Object.keys(QUERIES).map((_, i) => (i === last ? `<${i}\r>` : `<${i}>`)).join(''));
    const want = await answers(output);
    assert.match(want, /\x1b\[\?1;2c/);
    await typedWhole(term, want);
    assert.equal(t.replies, '');
  });

  test('colour queries get one answer each, and setting a colour passes', OPTS, async () => {
    const { t, term, print } = await h.attached();
    print(`${Object.values(COLOUR_QUERIES).join('+')}\x1b]11;#102030\x1b\\\x1b]8;;http://x.test\x1b\\link\x1b]8;;\x1b\\.`);
    await t.shows('+++\x1b]11;#102030\x07\x1b]8;;http://x.test\x07link\x1b]8;;\x07.');
    await until(() => (h.typed(term).match(/rgb:/g) ?? []).length === 6, 10_000, 'six answers');
    assert.deepEqual(h.typed(term).match(/\x1b\]\d+/g), ['4', '11', '10', '11', '12', '11'].map((n) => `\x1b]${n}`));
  });

  // Invariant: a query cut in two by the backend's message size is still one query.
  test('a query across the end of a message reaches no terminal', OPTS, async () => {
    const { t, term, print } = await h.attached();
    for (const query of ['\x1b[?2004$p', '\x1b]11;?\x1b\\', '\x1bP$qm\x1b\\']) {
      for (let before = 1; before < query.length; before++) {
        const from = t.size;
        print(`${'x'.repeat(64 * 1024 - before)}${query}END`);
        await until(() => t.size >= from + 64 * 1024 - before + 3, 10_000, 'the output');
        assert.ok(/^x+END$/.test(t.raw.slice(from)), JSON.stringify([query, before, t.raw.slice(-40)]));
      }
    }
    assert.ok(h.typed(term).length > 0);
    assert.equal(t.replies, '');
  });

  test('what the page handles passes unchanged: a sequence broken off is dropped, and modes only if known', OPTS, async () => {
    const { t, print } = await h.attached();
    const passes = '\x1b[1;2H\x1b[38;2;1;2;3m\x1b[4:3m\x1b[2 q\x1b[!p\x1b(0q\x1b(B\x1b7\x1b8\x1b[?25l\x1b[?25h\x1b[3b\x1b]2;a title\x07\x1b[?1000;1006h';
    print(`[${passes}|\x1b[?1000;1001;9999h|\x1b[?9999h|\x1b[12\x18|\x1b[3\x1b[4m|\x1b]52;c;AAAA\x07]`);
    await t.shows(`[${passes}|\x1b[?1000h||\x18|\x1b[4m|]`);
  });
});

// Invariant: an attached client goes on unchanged when the shell is observed: it ignores the message.
test('observing a shell changes nothing for an attached client', OPTS, async () => {
  const { t, shell, print } = await h.attached({ access: 'read' });
  await h.use('boss', 'observe_shell', { shell, wake: 'output' });
  await h.use('boss', 'observe_shell', { shell, stop: true });
  print('after-observing');
  await t.shows('after-observing');
  assert.ok(!t.raw.includes('observers'), t.raw);
});

// Invariant: agents are held back by what the user enters, never by what the terminal reports by itself.
describe('the user line', { concurrency: 4 }, () => {
  const FOCUS = '\x1b[I\x1b[O';
  const MOUSE = '\x1b[<0;10;5M\x1b[<0;10;5m\x1b[<64;1;1M';
  const X10_MOUSE = '\x1b[M !!\x1b[M#[I';
  const setup = async (o) => {
    const c = await h.attached({ before: PROMPT, access: 'type', ...o });
    const held = async () => (await h.use('boss', 'list_shells')).shells.find((s) => s.shell === c.shell).userLine;
    assert.equal(await held(), false);
    return { ...c, held };
  };

  test('focus and mouse reports reach the program and hold nobody back, also in two reads', OPTS, async () => {
    const { t, term, held } = await setup({ constants: { REPORT_WAIT_S: 30 } });
    t.type(FOCUS + MOUSE + X10_MOUSE);
    await typedWhole(term, FOCUS + MOUSE + X10_MOUSE);
    let sent = FOCUS + MOUSE + X10_MOUSE;
    for (const report of ['\x1b[I', '\x1b[<0;10;5M', '\x1b[M !!']) {
      for (let at = 1; at < report.length; at++) {
        t.type(report.slice(0, at));
        await pause(20); // Two reads.
        t.type(report.slice(at));
        sent += report;
        await typedWhole(term, sent);
      }
    }
    assert.equal(await held(), false);
  });

  for (const [what, bytes] of [['a letter', 'a'], ['a paste', '\x1b[200~text\x1b[201~'], ['Escape alone', '\x1b'], ['an arrow key', '\x1b[A'], ['Alt and a letter', '\x1bf'], ['a key after a report', '\x1b[Ia'], ['the start of a report alone', '\x1b[<']]) {
    test(`${what} holds agents back until the next prompt`, OPTS, async () => {
      const { t, term, held, print } = await setup();
      t.type(bytes);
      await typedWhole(term, bytes);
      assert.equal(await held(), true);
      print(`\r\n${PROMPT}`);
      await until(async () => !(await held()), 10_000, 'the end of the line');
    });
  }
});

describe('the detach key', { concurrency: 4 }, () => {
  test('one press detaches, the message comes below the output, and the shell stays', OPTS, async () => {
    const { t, shell } = await h.attached({ before: 'one\r\ntwo\r\n' });
    t.type(DETACH);
    assert.deepEqual(await t.ended(), { code: 0, sameSettings: true });
    assert.ok(t.text().includes(`one\ntwo\nready\n[detached from ${shell}]\nstatus 0\n`), t.text());
    assert.deepEqual(await stateOf(shell), { kind: 'running' });
  });

  test('another key after it detaches, and the keys before it arrive', OPTS, async () => {
    const { t, term } = await h.attached();
    t.type(`before${DETACH}after`);
    assert.equal((await t.ended()).code, 0);
    await typedWhole(term, 'before');
  });

  // Invariant: what was typed before the detach key arrives, however much output or input is under way.
  test('keys typed right before it arrive while the shell prints without pause', OPTS, async () => {
    for (let run = 0; run < 12; run++) {
      const { t, term } = await h.attached();
      const from = t.size;
      const flood = setInterval(() => { if (term.ws.bufferedAmount < MB) term.ws.send(Buffer.alloc(200_000, 'output\r\n')); }, 1);
      try {
        await until(() => t.size > from + MB, 10_000, 'the output');
        t.type(`make\r${DETACH}z`);
        assert.equal((await t.ended()).code, 0);
        await typedWhole(term, 'make\r');
      } finally { clearInterval(flood); }
    }
  });

  test('a paste still being sent when it is pressed arrives whole', OPTS, async () => {
    const { t, term } = await h.attached();
    const paste = 'pasted text\n'.repeat((2 * MB) / 12);
    t.type(`${paste}${DETACH}z`);
    assert.equal((await t.ended()).code, 0);
    await until(() => h.typed(term) === paste, 10_000, 'the whole paste');
  });

  // Invariant: a link that is only slow gets all the time it needs, as long as input goes out.
  test('a paste over a slow link arrives whole, however long it takes', OPTS, async () => {
    const relay = await h.relay();
    const { shell, term } = await h.openAsUser();
    const t = openCct(['attach', '--endpoint', relay.url, shell]);
    try {
      await t.shows('\x1b[J');
      // Slow for longer than LEAVE_WAIT_S after the detach, while most of the paste is unsent. At this rate the
      // system takes more input about every second, but calls the socket writable only after several.
      relay.slow(300_000, 1_600_000);
      const paste = 'pasted text\n'.repeat((8 * MB) / 12);
      t.type(`${paste}${DETACH}z`);
      assert.equal((await t.ended(30_000)).code, 0);
      assert.ok(t.raw.includes(`[detached from ${shell}]\r\n`), t.raw.slice(-300));
      await until(() => h.typed(term) === paste, 10_000, 'the whole paste');
    } finally { t.close(); }
  });

  // Invariant: a detach the server did not confirm says so.
  test('without an answer to the Close, the message warns about the last input', OPTS, async () => {
    const relay = await h.relay();
    const { shell } = await h.openAsUser();
    const t = openCct(['attach', '--endpoint', relay.url, shell], { constants: { LEAVE_WAIT_S: 0.3 } });
    try {
      await t.shows('\x1b[J');
      relay.stall();
      t.type(`make\r${DETACH}z`);
      assert.deepEqual(await t.ended(), { code: 0, sameSettings: true });
      assert.ok(t.raw.includes(`[detached from ${shell}] input typed last may not have arrived\r\n`), t.raw);
    } finally { t.close(); }
  });

  // Invariant: only the server's answer to the client's own Close proves that the input was read.
  for (const [what, code, warning] of [['the answer to its Close', 1000, ''], ['a Close because another client attached', 4000, ' input typed last may not have arrived'], ['a Close because the shell was closed', 4001, ' input typed last may not have arrived']]) {
    test(`while detaching, ${what} ${warning ? 'gives the warning' : 'gives none'}`, OPTS, async () => {
      const { t, closing, answer, close } = await attachToSilent({ constants: { LEAVE_WAIT_S: 30 } });
      try {
        t.type(`make\r${DETACH}z`);
        await closing;
        answer(code);
        assert.deepEqual(await t.ended(), { code: 0, sameSettings: true });
        assert.ok(t.raw.includes(`[detached from s]${warning}\r\n`), t.raw);
      } finally { close(); }
    });
  }

  // Invariant: no state of the link or the server keeps the user in, and what waits to be sent stays bounded.
  for (const [what, constants] of [['within the limit', {}], ['over the limit, where input is dropped with a bell', { OUTBOX_LIMIT_BYTES: MB }]]) {
    test(`it works on a link that takes nothing, after an 8 MB paste ${what}`, OPTS, async () => {
      const relay = await h.relay();
      const { shell } = await h.openAsUser();
      const t = openCct(['attach', '--endpoint', relay.url, shell], { constants: { LEAVE_WAIT_S: 0.3, ...constants } });
      try {
        await t.shows('\x1b[J');
        relay.stall();
        t.type('x'.repeat(8 * MB) + DETACH);
        assert.deepEqual(await t.ended(20_000), { code: 0, sameSettings: true });
        assert.ok(t.raw.includes(`[detached from ${shell}] input typed last may not have arrived`));
        assert.equal(t.raw.includes('\x07\x07'), 'OUTBOX_LIMIT_BYTES' in constants);
      } finally { t.close(); }
    });
  }

  test('pressed twice it arrives once', OPTS, async () => {
    const { t, term } = await h.attached({ constants: { DETACH_WAIT_S: 30 } });
    t.type(`a${DETACH}${DETACH}b`);
    await typedWhole(term, `a${DETACH}b`);
    t.type(DETACH);
    await pause(20); // Two reads.
    t.type(DETACH);
    await typedWhole(term, `a${DETACH}b${DETACH}`);
  });

  test('--detach-key names another, and the default one then passes', OPTS, async () => {
    const { t, term } = await h.attached({ args: ['--detach-key', 'ctrl-q'] });
    t.type(`${DETACH}x`);
    await typedWhole(term, `${DETACH}x`);
    t.type('\x11');
    assert.equal((await t.ended()).code, 0);
  });
});

// Ways an attach ends, and what each gives.
describe('the end', { concurrency: 4 }, () => {
  // Invariant: `cct attach` takes a shell, and only a takeover takes it from `cct`.
  test('cct takes a shell from a page, keeps it against one that reconnects, and loses it to a takeover', OPTS, async () => {
    const { shell, term } = await h.openAsUser();
    const page = await attach(h.plugin.port, shell);
    const { connection } = await until(() => page.text.find((m) => m.type === 'hello'), 10_000, 'the hello');
    const t = h.open(['attach', shell]);
    await until(() => page.closed === 4000, 10_000, 'the page to be detached');
    await t.shows('\x1b[J');
    const back = await attach(h.plugin.port, shell, { connection });
    await until(() => back.closed === 4000, 10_000, 'the page to be refused');
    term.ws.send(Buffer.from('still here'));
    await t.shows('still here');
    await attach(h.plugin.port, shell, { takeover: true });
    assert.deepEqual(await t.ended(), { code: 0, sameSettings: true });
    assert.ok(t.raw.includes(`[${shell} is now open in another window]`));
  });

  // Invariant: the program's last output shows whole before the client ends with its code.
  test("a shell that exits gives its code after all its output", OPTS, async () => {
    const { t, term, shell } = await h.attached();
    const from = t.size;
    const output = `${'0123456789abcde\n'.repeat((3 * MB) / 16)}the end`;
    term.ws.send(Buffer.from(output));
    h.exit(term, 7);
    assert.deepEqual(await t.ended(40_000), { code: 7, sameSettings: true });
    assert.ok(t.raw.slice(from).startsWith(output), 'output is missing');
    assert.ok(t.raw.includes(`[shell ${shell} exited]`));
  });

  test('a shell ended by a signal gives 128 and its number', OPTS, async () => {
    const { t, term } = await h.attached();
    h.exit(term, null, 'SIGKILL');
    assert.equal((await t.ended()).code, 137);
  });

  test('attaching to a shell that has ended shows all its output, many reads long, and gives its code', OPTS, async () => {
    const s = await h.openAsUser();
    const lines = 5000;
    const coloured = Array.from({ length: 12 }, (_, i) => `\x1b[38;2;${i};100;200m words`).join('');
    s.term.ws.send(Buffer.from(Array.from({ length: lines }, (_, i) => `${i}${coloured}\x1b[m\r\n`).join('')));
    h.exit(s.term, 3);
    await until(async () => (await stateOf(s.shell)).kind === 'exited', 10_000, 'the exit');
    const t = h.open(['attach', s.shell]);
    assert.deepEqual(await t.ended(), { code: 3, sameSettings: true });
    assert.ok(t.size > MB, `only ${t.size} bytes`);
    const shown = t.text().split('\n').filter((l) => / words$/.test(l)).map((l) => parseInt(l, 10));
    assert.deepEqual(shown, Array.from({ length: lines }, (_, i) => i));
  });

  test('a shell that exits while a client attaches, so that its state comes before the hello, shows its screen', OPTS, async () => {
    const state = { kind: 'exited', code: 4, signal: null };
    const { t, close } = await attachToWs(async (ws) => {
      ws.send(JSON.stringify({ type: 'state', state }));
      await pause(200); // Time to end too early.
      ws.send(JSON.stringify({ type: 'hello', state }));
      ws.send(Buffer.from('the last screen'));
    });
    try {
      assert.deepEqual(await t.ended(), { code: 4, sameSettings: true });
      assert.match(t.text(), /^the last screen$/m);
    } finally { close(); }
  });

  for (const [what, end, message] of [
    ['closed elsewhere', async ({ shell }) => { await api(h.plugin.port, 'DELETE', `/api/sessions/${shell}`); }, /shell \w+ was closed/],
    ['failed', ({ term }) => term.ws.send(JSON.stringify({ type: 'failed', code: 'X', error: 'the provider died' })), /shell \w+ failed: the provider died/],
    ['ended with cc', ({ term }) => term.ws.terminate(), /shell \w+ ended/],
  ]) {
    test(`a shell that was ${what} gives 255 and says so`, OPTS, async () => {
      const c = await h.attached();
      await end(c);
      assert.deepEqual(await c.t.ended(), { code: 255, sameSettings: true });
      assert.ok(c.t.raw.includes(`cct: ${h.endpoint}: `));
      assert.match(c.t.raw, message);
    });
  }
});

// Invariant: the message comes below what the user's own screen shows, however a program switched screens.
describe('leaving the alternate screen', { concurrency: 3 }, () => {
  for (const mode of ['47', '1047', '1049']) {
    test(`turned on by ?${mode}h, a detach brings the user's screen back unharmed`, OPTS, async () => {
      const { t, print } = await h.attached({ before: Array.from({ length: 30 }, (_, i) => `line ${i}\r\n`).join('') });
      print(`\x1b[?${mode}h\x1b[H\x1b[2Jprogram`);
      await t.shows('program');
      t.type(DETACH);
      assert.deepEqual(await t.ended(), { code: 0, sameSettings: true });
      assert.match(t.text(), new RegExp(`${Array.from({ length: 30 }, (_, i) => `line ${i}\n`).join('')}ready\n\\[detached`));
      assert.equal(t.term.buffer.active.type, 'normal');
    });
  }
});

// Turns on every mode that passes, and leaves nothing else at its default either.
const EVERYTHING_ON = [
  '\x1b[?1049h', '\x1b[4;20h', '\x1b[?1;6;9;12;45;66;1000;1002;1003;1004;1006;1016;2004;2026h', '\x1b[?7;25l', '\x1b=',
  '\x1b[5;10r', '\x1b[1;4;31;42m', '\x1b(0', '\x1b[4 q', '\x1b]8;;http://x.test\x07', '\x1b]4;1;#010203\x07', '\x1b]10;#010203;#040506\x07',
].join('');

// All of a terminal's state that outlives a program.
function settingsOf(term) {
  const core = term._core;
  const { scrollTop, scrollBottom } = core.buffer;
  return {
    modes: { ...Object.fromEntries(['applicationCursorKeysMode', 'applicationKeypadMode', 'bracketedPasteMode', 'insertMode', 'mouseTrackingMode', 'originMode', 'reverseWraparoundMode', 'sendFocusMode', 'synchronizedOutputMode', 'wraparoundMode'].map((k) => [k, term.modes[k]])) },
    encoding: core.coreMouseService.activeEncoding,
    newline: term.options.convertEol,
    cursorHidden: core.coreService.isCursorHidden,
    cursorStyle: core.coreService.decPrivateModes.cursorStyle,
    buffer: term.buffer.active.type,
    scroll: [scrollTop, scrollBottom],
  };
}

// Invariant: whatever ends the client, the terminal is as before it started.
describe('the terminal afterwards', { concurrency: 4 }, () => {
  const restored = async (t, code) => {
    assert.deepEqual(await t.ended(), { code, sameSettings: true });
    assert.deepEqual(settingsOf(t.term), settingsOf(newTerminal()));
    assert.equal(t.replies.replace(/\x1b\[[IO]/g, ''), '');
    // The colours set are reset, and no others.
    assert.deepEqual(t.raw.match(/\x1b\]1\d\d[^\x07]*\x07/g), ['\x1b]104\x07', '\x1b]110\x07', '\x1b]111\x07']);
    assert.ok(t.raw.lastIndexOf('\x1b[23;0t') > t.raw.indexOf('\x1b[22;0t') && t.raw.includes('\x1b[22;0t'), 'the title');
    assert.ok(t.raw.lastIndexOf('\x1b]8;;\x07') > t.raw.lastIndexOf('\x1b]8;;http'), 'the link');
    // Text after it is plain: no character set, colour or link is left on.
    const row = t.text().split('\n').findIndex((l) => l === `status ${code}`);
    const cell = t.term.buffer.active.getLine(row)?.getCell(0);
    assert.ok(cell?.isAttributeDefault(), t.text());
  };
  const messy = async (where = {}) => {
    const c = await h.attached(where);
    c.print(`${EVERYTHING_ON}on`);
    await c.t.shows('on', 10_000);
    await until(async () => { await c.t.drawn(); return c.t.term.modes.originMode; }, 10_000, 'the modes');
    return c;
  };

  test('after a detach', OPTS, async () => {
    const { t } = await messy();
    t.type(DETACH);
    await restored(t, 0);
  });
  test('after an exit', OPTS, async () => {
    const { t, term } = await messy();
    h.exit(term, 5);
    await restored(t, 5);
  });
  test('after another client took the shell', OPTS, async () => {
    const { t, shell } = await messy();
    await attach(h.plugin.port, shell, { takeover: true });
    await restored(t, 0);
  });
  test('after a lost connection', OPTS, async () => {
    const relay = await h.relay();
    const { shell, term } = await h.openAsUser();
    const t = openCct(['attach', '--endpoint', relay.url, shell]);
    await t.shows('\x1b[J');
    term.ws.send(Buffer.from(`${EVERYTHING_ON}on`));
    await until(async () => { await t.drawn(); return t.term.modes.originMode; }, 10_000, 'the modes');
    relay.cut();
    await restored(t, 255);
    assert.ok(t.raw.includes(`cct: ${relay.url}: lost the connection`));
    t.close();
  });
  for (const [name, code] of [['SIGTERM', 143], ['SIGHUP', 129], ['SIGINT', 130], ['SIGQUIT', 131]]) {
    test(`after ${name}`, OPTS, async () => {
      const { t } = await messy();
      process.kill(t.pid, name);
      await restored(t, code);
    });
  }

  test('after an error nobody foresaw, which is shown', OPTS, async () => {
    const { t, close } = await attachToWs((ws) => {
      ws.send(JSON.stringify({ type: 'hello', state: { kind: 'running' } }));
      ws.send(Buffer.from(`${EVERYTHING_ON}on`));
      ws.send('not JSON');
    });
    try {
      await restored(t, 1);
      assert.ok(t.raw.lastIndexOf('Traceback') > t.raw.lastIndexOf('\x1b[23;0t'));
    } finally { close(); }
  });

  // `EVERYTHING_ON` sets one on the alternate screen, which takes it along.
  test('a scroll region set on the normal screen is gone', OPTS, async () => {
    const { t, print } = await h.attached();
    print('\x1b[5;10rset');
    await t.shows('set');
    await t.drawn();
    assert.deepEqual(settingsOf(t.term).scroll, [4, 9]);
    t.type(DETACH);
    assert.equal((await t.ended()).code, 0);
    assert.deepEqual(settingsOf(t.term).scroll, settingsOf(newTerminal()).scroll);
  });

  test("input the client has not read does not reach the user's own prompt", OPTS, async () => {
    const unread = (file) => Number(execFileSync('python3', ['-I', '-c', `import fcntl, os, struct, sys, termios
print(struct.unpack('i', fcntl.ioctl(os.open(sys.argv[1], os.O_RDONLY | os.O_NOCTTY), termios.FIONREAD, bytes(4)))[0])`, file], { encoding: 'utf8' }));
    // Without -icanon only whole lines would count.
    const after = `stty -icanon; python3 -I -c 'import select; print("prompt gets", "input" if select.select([0], [], [], 0)[0] else "nothing")'`;
    const { t, closing, answer, close } = await attachToSilent({ after, constants: { LEAVE_WAIT_S: 30 } });
    try {
      t.type(`${DETACH}z`);
      await closing; // From here on it reads no more.
      t.type('rm precious\r');
      await until(() => unread(t.tty) === 12, 10_000, 'the unread input');
      answer(1000);
      assert.deepEqual(await t.ended(), { code: 0, sameSettings: true });
      await t.shows('prompt gets');
      await t.shows('prompt gets nothing\r\n', 2000);
    } finally { close(); }
  });

  test('a terminal that closes ends the client, not the shell', OPTS, async () => {
    const { t, shell } = await h.attached();
    const { pid } = t;
    assert.ok(alive(pid));
    t.proc.kill('SIGKILL');
    await until(() => !alive(pid), 10_000, 'the end of the client');
    assert.deepEqual(await stateOf(shell), { kind: 'running' });
  });
});
