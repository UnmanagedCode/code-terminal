import { test } from 'node:test';
import assert from 'node:assert/strict';
import xtermHeadless from '@xterm/headless';
import { FALLBACK_COLORS } from '../shared/terminal.js';
import { TerminalColors, parseColors } from '../lib/terminalColors.js';

const ST = '\x1b\\';
function setup() {
  const term = new xtermHeadless.Terminal({ allowProposedApi: true });
  const replies = [];
  const colors = new TerminalColors(term.parser, (d) => replies.push(d));
  const ask = async (seq) => {
    replies.length = 0;
    await new Promise((r) => term.write(seq, r));
    return replies.join('');
  };
  return { colors, ask };
}
const reply = (ident, hex) => `\x1b]${ident};rgb:${[1, 3, 5].map((i) => hex.slice(i, i + 2).repeat(2)).join('/')}${ST}`;

test('foreground, background and cursor queries answer the fallback, then the page\'s colours', async () => {
  const { colors, ask } = setup();
  const { foreground, background, cursor } = FALLBACK_COLORS.dark;
  assert.equal(await ask('\x1b]10;?\x07\x1b]11;?\x07\x1b]12;?\x07'), reply(10, foreground) + reply(11, background) + reply(12, cursor));
  colors.setPageColors({ foreground: '#010203', background: '#ffffff', cursor: '#0a0b0c' });
  assert.equal(await ask(`\x1b]10;?;?;?${ST}`), reply(10, '#010203') + reply(11, '#ffffff') + reply(12, '#0a0b0c'));
});

test('a translucent cursor is reported as it shows over the background', async () => {
  const { colors, ask } = setup();
  colors.setPageColors({ foreground: '#000000', background: '#ffffff', cursor: '#00000080' });
  assert.equal(await ask('\x1b]12;?\x07'), reply(12, '#7f7f7f'));
});

test('palette queries answer xterm\'s default 256 colours', async () => {
  const { ask } = setup();
  const expected = {
    1: '#cc0000', 15: '#eeeeec', // named
    16: '#000000', 231: '#ffffff', // the cube's ends
    24: '#005f87', 67: '#5f87af', 110: '#87afd7', 153: '#afd7ff', 190: '#d7ff00', 197: '#ff005f', // every level in every channel
    232: '#080808', 255: '#eeeeee', // the grey ramp's ends
  };
  for (const [index, color] of Object.entries(expected)) assert.equal(await ask(`\x1b]4;${index};?\x07`), reply(`4;${index}`, color), index);
  assert.equal(await ask('\x1b]4;1;?;232;?\x07'), reply('4;1', '#cc0000') + reply('4;232', '#080808'), 'two in one query');
  assert.equal(await ask('\x1b]4;256;?;x;?\x07'), '');
});

test('a colour a program set is what it reads back, until it is restored', async () => {
  const { colors, ask } = setup();
  colors.setPageColors({ foreground: '#010203', background: '#040506', cursor: '#070809' });
  assert.equal(await ask('\x1b]11;#fff\x07\x1b]4;3;rgb:12/34/56;4;rgb:1/2/3\x07\x1b]11;?\x07\x1b]4;3;?;4;?\x07'), reply(11, '#f0f0f0') + reply('4;3', '#123456') + reply('4;4', '#112233'));
  assert.equal(await ask('\x1b]111\x07\x1b]104;3\x07\x1b]11;?\x07\x1b]4;3;?;4;?\x07'), reply(11, '#040506') + reply('4;3', '#c4a000') + reply('4;4', '#112233'));
  assert.equal(await ask('\x1b]10;#102030\x07\x1b]104\x07\x1b]4;4;?\x07\x1b]10;?\x07'), reply('4;4', '#3465a4') + reply(10, '#102030'));
  assert.equal(await ask('\x1b]11;nonsense\x07\x1b]11;?\x07'), reply(11, '#040506'));
});

test('a colours message is accepted only with its three hex colours and nothing else', () => {
  const good = { type: 'colors', foreground: '#010203', background: '#040506', cursor: '#070809ff' };
  assert.deepEqual(parseColors(good), { foreground: '#010203', background: '#040506', cursor: '#070809ff' });
  for (const bad of [{ ...good, cursor: 'red' }, { ...good, cursor: '#fff' }, { ...good, cursor: undefined }, { ...good, extra: 1 }]) assert.equal(parseColors(bad), null);
});
