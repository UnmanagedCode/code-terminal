import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LOG_MAX_CHARS, OutputLog } from '../lib/outputLog.js';

function logOf(...chunks) {
  const log = new OutputLog();
  for (const c of chunks) log.append(Buffer.from(c));
  return log;
}
const text = (...chunks) => logOf(...chunks).read(0).text;

// Invariant: escape sequences never reach the text, and cursor moves separate what they separate on screen.
test('output becomes plain text: sequences dropped, cursor moves kept as breaks or spaces', () => {
  for (const [name, raw, want] of [
    ['colours', '\x1b[1;31mred\x1b[0m plain', 'red plain'],
    ['a title, ended by BEL or ST', '\x1b]0;title\x07a\x1b]2;t\x1b\\b', 'ab'],
    ['DCS, APC, PM and SOS strings', 'a\x1bPq#0\x1b\\b\x1b_x\x1b\\c\x1b^y\x1b\\d\x1bXz\x1b\\e', 'abcde'],
    ['a BEL inside a DCS string', '\x1bPa\x07b\x1b\\c', 'c'],
    ['eight-bit introducers', '\u009b31ma\u009d0;t\u009cb', 'ab'],
    ['charset and keypad escapes', '\x1b(Ba\x1b=b\x1b>c', 'abc'],
    ['private modes', '\x1b[?2004ha\x1b[?25lb', 'ab'],
    ['a string cut off by CAN', '\x1b]0;t\x18a', 'a'],
    ['CRLF', 'a\r\nb\r\n\r\nc', 'a\nb\n\nc'],
    ['several CRs before LF', 'a\r\r\nb', 'a\nb'],
    ['a sequence between CR and LF', 'a\r\x1b[K\nb', 'a\nb'],
    ['a lone CR', '10%\r20%', '10%\n20%'],
    ['a CR at the start of a line', 'a\r\n\x1b[?2004l\rb', 'a\nb'],
    ['cursor right', 'a\x1b[3Cb\x1b[Cc', 'a   b c'],
    ['other moves', 'a\x1b[5;1Hb\x1b[Ac\x1bMd', 'a\nb\nc\nd'],
    ['a move right after a newline', 'a\r\n\x1b[1;1Hb', 'a\nb'],
    ['two moves in a row', 'a\x1b[H\x1b[2Bb', 'a\nb'],
    ['backspace and bell', 'ab\b\x07c', 'abc'],
    ['tab', 'a\tb', 'a\tb'],
    ['non-ASCII', 'é€😀', 'é€😀'],
  ]) assert.equal(text(raw), want, name);
});

// Invariant: the text does not depend on how cc cuts the stream.
test('the same bytes give the same text for any chunk split', () => {
  const raw = Buffer.from('a\r\n\x1b[1;32mé😀\x1b[0m\r\r\n\x1b]0;tit\x1b\\x\x1b[4Cy\rz\x1b[2;2Hq\x1bPdcs\x1b\\\x1b(B!\r\n');
  const whole = text(raw);
  for (let at = 1; at < raw.length; at++) assert.equal(text(raw.subarray(0, at), raw.subarray(at)), whole, `split at ${at}`);
  assert.equal(text(...[...raw].map((b) => Buffer.from([b]))), whole, 'byte by byte');
});

// Invariant: a position keeps naming the same text, and discarded output is reported.
test('positions never shift, and output that was discarded reads as missed', () => {
  const log = logOf('first\r\n');
  const at = log.end;
  log.append(Buffer.from('marker\r\n'));
  assert.deepEqual(log.read(at), { text: 'marker\n', missed: false });
  log.append(Buffer.from('x'.repeat(LOG_MAX_CHARS - 'marker\n'.length)));
  assert.equal(log.read(at).missed, false);
  assert.equal(log.read(at, at + 6).text, 'marker');
  assert.equal(log.read(0).missed, true);
  log.append(Buffer.from('y'));
  const late = log.read(at);
  assert.equal(late.missed, true);
  assert.equal(late.text.length, LOG_MAX_CHARS);
  assert.equal(late.text.slice(0, 6), 'arker\n');
  assert.equal(log.end, at + 'marker\n'.length + LOG_MAX_CHARS - 'marker\n'.length + 1);
});

// Invariant: where the last line broke is known also once that text is discarded.
test('lastBreak is the position of the last newline, also after it was discarded', () => {
  assert.equal(logOf('abc').lastBreak, -1);
  assert.equal(logOf('ab\r', '\nc\r\ndef').lastBreak, 4);
  assert.equal(logOf('ab\rc').lastBreak, 2, 'a carriage return that starts a new line');
  const log = logOf('ab\r\n', 'x'.repeat(LOG_MAX_CHARS));
  assert.deepEqual([log.lastBreak, log.read(2).missed], [2, true]);
});

test('lastBreak stays right however far before the kept text the line broke', () => {
  for (const after of [0, 1, 700, 5000, LOG_MAX_CHARS]) {
    const log = logOf('ab\r\ncd\r\n', 'y'.repeat(after), 'x'.repeat(LOG_MAX_CHARS));
    assert.deepEqual([log.lastBreak, log.start], [5, 6 + after], `${after} characters between`);
  }
});

// Invariant: only a move to a row and column counts, at the position where it starts, before a line break it causes.
test('lastJump is where the output stood at the last absolute cursor move, for any chunk split', () => {
  const raw = Buffer.from('a\x1b[Hbc\r\n\x1b[5;1fdé\x1b[2;3Hf\x1b[Kg');
  const at = 'a\nbc\ndé'.length;
  assert.deepEqual([logOf(raw).lastJump, logOf(raw).jumps, logOf(raw).read(at).text], [at, 3, '\nfg']);
  for (let i = 1; i < raw.length; i++) assert.equal(logOf(raw.subarray(0, i), raw.subarray(i)).lastJump, at, `split at ${i}`);
  assert.equal(logOf(...[...raw].map((b) => Buffer.from([b]))).lastJump, at, 'byte by byte');
  assert.equal(logOf('\x1b[H').lastJump, 0);
  for (const other of ['abc\r\n', 'a\rb', 'a\x1b[Ab\x1b[2Bc\x1b[3Dd\x1b[4Ce', 'a\x1b[5Gb\x1b[3dc', 'a\x1b[?1049h\x1b[2J', '\x1b]0;[H\x07', '\x1b[>1H', 'a\x1b8b']) {
    assert.deepEqual([logOf(other).lastJump, logOf(other).jumps], [-1, 0], JSON.stringify(other));
  }
});

// Invariant: of a move and an input at one position, the log knows which came first.
test('a move at the position of an input counts from there only when it came after the input', () => {
  const log = logOf('a\r\n\x1b[H');
  assert.equal(log.lastJump, log.end);
  log.inputSent();
  assert.ok(log.lastJump < log.end);
  log.append(Buffer.from('\x1b[H'));
  assert.equal(log.lastJump, log.end);
  const start = logOf('\x1b[H');
  start.inputSent();
  assert.equal(start.lastJump, -1);
});

test('lineAround returns the whole line, however long, and only that line', () => {
  const long = 'w'.repeat(3000);
  const log = logOf(`before\r\n${long}HIT${long}\r\nafter`);
  const at = 'before\n'.length + long.length;
  assert.equal(log.lineAround(at, at + 3), `${long}HIT${long}`);
  assert.equal(log.lineAround(0, 1), 'before');
  assert.equal(log.lineAround(log.end - 1, log.end), 'after');
});

// A log with every mark it reports, as [text, position].
function marksOf(...chunks) {
  const marks = [];
  const log = new OutputLog({ onOsc: (t, position) => marks.push([t, position]) });
  for (const c of chunks) log.append(Buffer.from(c));
  return { marks, text: log.read(0).text };
}

// Invariant: a mark is reported once, with the same text and position, however cc cuts the stream.
test('an OSC ended by BEL is reported with its position, for any chunk split', () => {
  const raw = Buffer.from('é$ \x1b]7717;1;C\x07out\r\n\x1b[1mx\x1b]7717;1;E\x07%\r \r\x1b]7717;1;P;0;1\x07\u009d2;t\x07$ ');
  const whole = marksOf(raw);
  assert.deepEqual(whole, { marks: [['7717;1;C', 3], ['7717;1;E', 8], ['7717;1;P;0;1', 11], ['2;t', 11]], text: 'é$ out\nx%\n \n$ ' });
  for (let at = 1; at < raw.length; at++) assert.deepEqual(marksOf(raw.subarray(0, at), raw.subarray(at)), whole, `split at ${at}`);
  assert.deepEqual(marksOf(...[...raw].map((b) => Buffer.from([b]))), whole, 'byte by byte');
});

// Invariant: marks take no part in the text or the positions.
test('text and positions are the same with and without marks', () => {
  const mark = '\x1b]7717;1;C\x07';
  const parts = ['a', '\r', '\n', 'b\r', 'c', '\x1b[H', 'd', '\x1b[2C', 'e\r\n'];
  for (let k = 0; k <= parts.length; k++) {
    const marked = [...parts.slice(0, k), mark, ...parts.slice(k)];
    assert.equal(marksOf(marked.join('')).text, text(parts.join('')), `a mark before part ${k}`);
  }
});

test('an OSC that is too long, cut off or ended by ST is not reported, and what follows it is read as usual', () => {
  const longest = 'x'.repeat(80);
  assert.deepEqual(marksOf(`\x1b]${longest}\x07a`), { marks: [[longest, 0]], text: 'a' });
  for (const [what, osc] of [
    ['too long', `\x1b]${longest}y\x07`], ['far too long, in parts', ['\x1b]', ...Array(50).fill(longest), '\x07']],
    ['ended by ST', '\x1b]7717;1;C\x1b\\'], ['ended by the one-byte ST', '\x1b]7717;1;C\u009c'], ['cut off by CAN', '\x1b]7717;1;C\x18'],
    ['cut off by a colour', '\x1b]7717;1;C\x1b[31m'], ['a DCS', '\x1bP7717;1;C\x07\x1b\\'],
  ]) assert.deepEqual(marksOf(...[osc].flat(), 'a', '\x1b]7717;1;E\x07'), { marks: [['7717;1;E', 1]], text: 'a' }, what);
});
