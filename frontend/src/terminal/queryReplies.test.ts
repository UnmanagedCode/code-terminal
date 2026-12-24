// Real xterm under happy-dom: what its own reply code hands to onData.
import { afterEach, beforeEach, expect, test } from 'vitest';
import { Terminal } from '@xterm/xterm';
import { isQueryReply } from '../../../shared/terminalInput.js';
import { silenceQueryReplies } from './queryReplies';

const QUERIES = {
  'primary attributes': '\x1b[c',
  'secondary attributes': '\x1b[>c',
  status: '\x1b[5n',
  'cursor position': '\x1b[6n',
  'private cursor position': '\x1b[?6n',
  'private mode': '\x1b[?2004$p',
  'ANSI mode': '\x1b[4$p',
  'status string': '\x1bP$qm\x1b\\',
  foreground: '\x1b]10;?\x1b\\',
  background: '\x1b]11;?\x07',
  cursor: '\x1b]12;?\x07',
  'several special colours': '\x1b]10;?;?;?\x07',
  'palette colours': '\x1b]4;1;?;200;?\x07',
  'a palette query that also sets a colour': '\x1b]4;1;#123456;1;?\x07',
};

let t: Terminal;
let raw: string[];
let sent: string[];

beforeEach(() => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  t = new Terminal({ allowProposedApi: true });
  t.open(host);
  raw = [];
  sent = [];
});
afterEach(() => {
  t.dispose();
  document.body.innerHTML = '';
});

function silence() {
  const isReply = silenceQueryReplies(t);
  t.onData((d) => { raw.push(d); if (!isReply(d)) sent.push(d); });
}
const write = (data: string) => new Promise<void>((r) => t.write(data, r));

test.each(Object.entries(QUERIES))('an unsilenced terminal answers %s with recognisable replies; a silenced one sends nothing', async (name, query) => {
  const plain: string[] = [];
  const off = t.onData((d) => plain.push(d));
  await write(`\r\nab${query}`); // Off row 1, where a cursor-position reply can equal Shift+F3.
  off.dispose();
  expect(plain.length, name).toBeGreaterThan(0);
  for (const d of plain) expect(isQueryReply(d), JSON.stringify(d)).toBe(true);
  silence();
  await write(query);
  expect(sent).toEqual([]);
});

test('Shift+F3 goes out though a cursor-position reply can look the same', async () => {
  silence();
  await write('\x1b[1;2H\x1b[6n');
  expect(sent).toEqual([]);
  t.input('\x1b[1;2R');
  expect(sent).toEqual(['\x1b[1;2R']);
});

test('a paste goes out byte for byte, even one that equals a reply, right after a query', async () => {
  silence();
  const reply = '\x1b]11;rgb:0000/0000/0000\x1b\\';
  await write(QUERIES.background);
  await Promise.resolve();
  for (const text of ['ls -l', reply, '\x1b[?1;2c', '\x1b[0n']) t.paste(text);
  expect(sent).toEqual(['ls -l', reply, '\x1b[?1;2c', '\x1b[0n']);
});

test('a program can still set a colour', async () => {
  silence();
  await write('\x1b]4;1;#123456\x07\x1b]4;1;?\x07');
  expect(raw).toEqual(['\x1b]4;1;rgb:1212/3434/5656\x1b\\']);
  expect(sent).toEqual([]);
});
