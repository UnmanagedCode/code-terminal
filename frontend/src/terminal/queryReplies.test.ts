// Real xterm under happy-dom: what its own reply code hands to onData.
import { afterEach, beforeEach, expect, test } from 'vitest';
import { Terminal } from '@xterm/xterm';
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
let sent: string[];

beforeEach(() => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  t = new Terminal();
  t.open(host);
  sent = [];
});
afterEach(() => {
  t.dispose();
  document.body.innerHTML = '';
});

function silence() {
  silenceQueryReplies(t);
  t.onData((d) => sent.push(d));
}
const write = (data: string) => new Promise<void>((r) => t.write(data, r));

test.each(Object.entries(QUERIES))('an unsilenced terminal answers %s; a silenced one sends nothing', async (name, query) => {
  const plain: string[] = [];
  const off = t.onData((d) => plain.push(d));
  await write(query);
  off.dispose();
  expect(plain.length, name).toBeGreaterThan(0);
  silence();
  await write(query);
  expect(sent).toEqual([]);
});

test('a program can still set a colour', async () => {
  const set: string[] = [];
  // Handlers registered later run first, so this one gets what the silencing lets through.
  t.parser.registerOscHandler(4, (data) => { set.push(data); return false; });
  silence();
  await write('\x1b]4;1;#123456\x07');
  expect(set).toEqual(['1;#123456']);
});
