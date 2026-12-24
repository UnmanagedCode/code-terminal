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

test('lineAround returns the whole line, however long, and only that line', () => {
  const long = 'w'.repeat(3000);
  const log = logOf(`before\r\n${long}HIT${long}\r\nafter`);
  const at = 'before\n'.length + long.length;
  assert.equal(log.lineAround(at, at + 3), `${long}HIT${long}`);
  assert.equal(log.lineAround(0, 1), 'before');
  assert.equal(log.lineAround(log.end - 1, log.end), 'after');
});

test('midSequence is true exactly while an escape sequence is unfinished', () => {
  const log = logOf('a\x1b[3');
  assert.equal(log.midSequence, true);
  log.append(Buffer.from('1m'));
  assert.equal(log.midSequence, false);
});
