// Answers a program's colour queries (OSC 4, 10, 11, 12) for the backend's
// mirror, which has no theme of its own: in xterm's reply format, from the
// colours the page reported, the ones programs set, and xterm's palette.
import { FALLBACK_COLORS } from '../shared/terminal.js';

const COLOR_RE = /^#[\da-f]{6}(?:[\da-f]{2})?$/i;
const SPECIAL = ['foreground', 'background', 'cursor']; // OSC 10, 11, 12
const FIRST_SPECIAL_OSC = 10;
const RESTORE = 100; // OSC 104, 110, 111 and 112 undo OSC 4, 10, 11 and 12.

// xterm's default ANSI colours (its DEFAULT_ANSI_COLORS): 16 named, a 6×6×6 cube, 24 greys.
const PALETTE = [
  '2e3436', 'cc0000', '4e9a06', 'c4a000', '3465a4', '75507b', '06989a', 'd3d7cf',
  '555753', 'ef2929', '8ae234', 'fce94f', '729fcf', 'ad7fa8', '34e2e2', 'eeeeec',
].map((h) => rgbOf(`#${h}`));
const CUBE = [0x00, 0x5f, 0x87, 0xaf, 0xd7, 0xff];
for (let i = 0; i < 216; i++) PALETTE.push([CUBE[Math.floor(i / 36)], CUBE[Math.floor(i / 6) % 6], CUBE[i % 6]]);
for (let i = 0; i < 24; i++) PALETTE.push(Array(3).fill(8 + i * 10));

function rgbOf(hex) { return [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16)); }

// The page's colours as xterm shows them: a translucent cursor is blended over the background.
function shown({ foreground, background, cursor }) {
  const back = rgbOf(background);
  const alpha = cursor.length === 9 ? parseInt(cursor.slice(7), 16) / 255 : 1;
  return {
    foreground: rgbOf(foreground),
    background: back,
    cursor: rgbOf(cursor).map((v, i) => back[i] + Math.round((v - back[i]) * alpha)),
  };
}

// A colour a program names (`rgb:r/g/b` or `#rgb`, 1-4 digits a channel), as xterm reads it.
function parseSpec(spec) {
  const m = /^rgb:([\da-f]{1,4})\/([\da-f]{1,4})\/([\da-f]{1,4})$/i.exec(spec);
  if (m) {
    const [, ...channels] = m;
    if (channels.some((c) => c.length !== channels[0].length)) return null;
    return channels.map((c) => Math.round((parseInt(c, 16) / (16 ** c.length - 1)) * 255));
  }
  const digits = /^#((?:[\da-f]{3}){1,4})$/i.exec(spec)?.[1];
  if (!digits) return null;
  const n = digits.length / 3;
  return [0, 1, 2].map((i) => {
    const v = parseInt(digits.slice(i * n, (i + 1) * n), 16);
    return n === 1 ? v << 4 : v >> (4 * (n - 2));
  });
}

const channel = (v) => v.toString(16).padStart(2, '0').repeat(2);

// The colours of a browser message, or null when it is not one.
export function parseColors(m) {
  if (Object.keys(m).some((k) => k !== 'type' && !SPECIAL.includes(k))) return null;
  if (!SPECIAL.every((k) => typeof m[k] === 'string' && COLOR_RE.test(m[k]))) return null;
  return { foreground: m.foreground, background: m.background, cursor: m.cursor };
}

export class TerminalColors {
  #page = shown(FALLBACK_COLORS.dark);
  // What programs set: a palette index or one of SPECIAL → [r, g, b].
  #set = new Map();
  #reply;

  // `parser` is the mirror's; `reply` sends an answer to the program.
  constructor(parser, reply) {
    this.#reply = reply;
    parser.registerOscHandler(4, (data) => this.#indexed(data));
    parser.registerOscHandler(4 + RESTORE, (data) => this.#restoreIndexed(data));
    SPECIAL.forEach((_name, i) => {
      const osc = FIRST_SPECIAL_OSC + i;
      // Further values address the next special colours: `OSC 10;?;?` asks for foreground and background.
      parser.registerOscHandler(osc, (data) => {
        data.split(';').slice(0, SPECIAL.length - i).forEach((spec, k) => this.#use(SPECIAL[i + k], `${osc + k}`, spec));
        return true;
      });
      parser.registerOscHandler(osc + RESTORE, () => { this.#set.delete(SPECIAL[i]); return true; });
    });
  }

  setPageColors(colors) { this.#page = shown(colors); }

  #use(key, ident, spec) {
    if (spec === '?') {
      const rgb = this.#set.get(key) ?? this.#page[key] ?? PALETTE[key];
      this.#reply(`\x1b]${ident};rgb:${rgb.map(channel).join('/')}\x1b\\`);
      return;
    }
    const rgb = parseSpec(spec);
    if (rgb) this.#set.set(key, rgb);
  }

  #indexed(data) {
    const slots = data.split(';');
    for (let i = 0; i + 1 < slots.length; i += 2) {
      const index = /^\d+$/.test(slots[i]) ? Number(slots[i]) : NaN;
      if (index < PALETTE.length) this.#use(index, `4;${index}`, slots[i + 1]);
    }
    return true;
  }

  #restoreIndexed(data) {
    if (data) for (const s of data.split(';')) { if (/^\d+$/.test(s)) this.#set.delete(Number(s)); }
    else for (const key of this.#set.keys()) { if (typeof key === 'number') this.#set.delete(key); }
    return true;
  }
}
