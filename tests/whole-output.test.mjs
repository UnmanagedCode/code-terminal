import { test } from 'node:test';
import assert from 'node:assert/strict';
import xtermHeadless from '@xterm/headless';
import { SEQUENCE_MAX_BYTES, WholeOutput } from '../lib/wholeOutput.js';
import { cellsOf } from './helpers.mjs';

const CANCEL = '\x18'; // Ends any sequence, so nothing is left held back.
const newTerm = () => new xtermHeadless.Terminal({ cols: 30, rows: 8, allowProposedApi: true, logLevel: 'off' });
const write = (t, data) => new Promise((r) => t.write(data, r));

// Pieces of sequences, whole and broken, in the 7-bit and 8-bit forms, with text that shows where one ended.
const PARTS = [
  'a', 'Z', ' ', '\r\n', '\t', '—', '漢', '😀', '\u00a0', '\ufeff', '\x1b', '\x1b[', '\x9b', '1', ';', '3', '?', '<', '$', ' ', '!', 'm', 'H', 'J', 'q', 'p', '\x1b[1;31m', '\x1b[2;3H',
  '\x1b]', '\x9d', '0;t', '\x07', '\x1b\\', '\x9c', '\x1bP', '\x90', '+q', '\x1bX', '\x1b_', '\x1b^', '\x9f', '\x18', '\x1a', '\x7f', '\x1b(', '\x1b#8', '\x85', '\x1bc', '\n',
].map((s) => Buffer.from(s));
const BROKEN = [[0xff], [0xc3], [0xe2, 0x80], [0xf0, 0x9f], [0x80], [0xc0, 0x80], [0xed, 0xa0, 0x80], [0xe0, 0x80, 0x80]].map((b) => Buffer.from(b));

// A fixed pseudo-random sequence, so a failure repeats.
function random(seed) {
  let x = seed;
  return (n) => { x = (Math.imul(x, 1103515245) + 12345) >>> 0; return (x >>> 8) % n; };
}

test('cut at any byte, output reaches a terminal as if it had come in one write', async () => {
  for (let seed = 1; seed <= 400; seed++) {
    const pick = random(seed);
    const parts = [...PARTS, ...BROKEN];
    const input = Buffer.concat([...Array.from({ length: 25 }, () => parts[pick(parts.length)]), Buffer.from(`${CANCEL}end`)]);
    const [once, cut] = [newTerm(), newTerm()];
    await write(once, input);
    const whole = new WholeOutput();
    const passed = [];
    for (let at = 0; at < input.length;) {
      const size = 1 + pick(4);
      const piece = whole.push(input.subarray(at, at + size));
      passed.push(piece);
      if (piece.length) await write(cut, piece);
      at += size;
    }
    const what = `seed ${seed}: ${JSON.stringify(input.toString('latin1'))}`;
    assert.deepEqual(Buffer.concat(passed), input, what);
    assert.deepEqual(cellsOf(cut), cellsOf(once), what);
  }
});

test('nothing is passed on that ends inside a character or a sequence', () => {
  for (const [first, second] of [['a\x1b[1;3', '1mb'], ['a\x1b', '[6n'], ['a\x1b]0;ti', 'tle\x07b'], ['a\x1bP$q', 'm\x1b\\'], ['a\x1b(', '0b']]) {
    const whole = new WholeOutput();
    assert.equal(whole.push(Buffer.from(first)).toString(), 'a', JSON.stringify(first));
    assert.equal(whole.push(Buffer.from(second)).toString(), first.slice(1) + second);
  }
  const whole = new WholeOutput();
  const dash = Buffer.from('a—');
  assert.deepEqual([1, 2, 3, 4].map((n) => whole.push(dash.subarray(n - 1, n)).toString()), ['a', '', '', '—']);
});

test('a sequence too long to hold back is dropped whole, and what follows is not', () => {
  for (const end of ['\x07', '\x1b\\']) {
    const whole = new WholeOutput();
    let out = whole.push(Buffer.from('a\x1b]1337;')).toString();
    const block = Buffer.alloc(64 * 1024, 'x');
    for (let n = 0; n <= SEQUENCE_MAX_BYTES; n += block.length) out += whole.push(block);
    out += whole.push(Buffer.from(`${end}b\x1b[1mc`));
    assert.equal(out.replace('\x1b\\', ''), 'ab\x1b[1mc');
  }
});
