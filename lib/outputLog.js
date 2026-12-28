// A shell's output as plain text, addressed by position: the number of
// characters printed since the shell started (docs/agent-shells.md → Positions).
import { StringDecoder } from 'node:string_decoder';

// The most characters kept; older ones are discarded and reported as missed.
export const LOG_MAX_CHARS = 1024 * 1024;
// The same while the shell is observed (docs/observing.md → The pause).
export const OBSERVED_MAX_CHARS = 64 * 1024 * 1024;
// Appends are merged up to this size, so single characters do not each cost an entry.
const CHUNK_CHARS = 4096;
// The most spaces one cursor-right becomes: wider than any terminal cc opens.
const MAX_GAP = 4096;
// Parameters of a control sequence past this length are ignored.
const SEQ_MAX = 256;
// An OSC string longer than this is not collected.
const OSC_MAX = 80;
// The DEC private modes that show the alternate screen.
const ALTERNATE_MODES = new Set([47, 1047, 1049]);

const PRINTABLE = /[\t\x20-\x7e\u00a0-\uffff]+/y;
const STRING_END = /[\x07\x18\x1a\x1b\x9c]/g;
// CSI finals and escape finals that move the cursor somewhere other than right.
const CSI_MOVES = new Set([...'ABDEFGHIZ`defu']);
const ESC_MOVES = new Set([...'8DEM']);

// `text` as one string of its own: V8 keeps one built by appending as a tree of
// its pieces, which takes many times the memory.
function flat(text) {
  const encoding = /[^\x00-\xff]/.test(text) ? 'utf16le' : 'latin1';
  return Buffer.from(text, encoding).toString(encoding);
}

export class OutputLog {
  #decoder = new StringDecoder('utf8');
  // [{at, text}], in order.
  #chunks = [];
  #end = 0;
  // The oldest position kept, and what bounds it: the characters kept, and the position from which all are.
  #start = 0;
  #limit = LOG_MAX_CHARS;
  #floor = Infinity;
  // ground | esc | csi | osc | string (DCS, SOS, PM, APC)
  #state = 'ground';
  // The control sequence or OSC string read so far, without its introducer.
  #seq = '';
  // A carriage return whose line break is not written yet: a newline may follow.
  #cr = false;
  #atLineStart = true;
  // [{from, to}] in order: what was printed on the alternate screen, `to` null while it still shows.
  #screens = [];
  // The alternate screen still shows, but the program that opened it is gone.
  #abandoned = false;
  #onOsc;

  // `onOsc(text, position)` runs for each OSC string that BEL ends, with where the output stands there.
  constructor({ onOsc = () => {} } = {}) { this.#onOsc = onOsc; }

  // The position after the last character.
  get end() { return this.#end; }
  // The oldest position still kept.
  get start() { return this.#start; }

  // Keeps the last `limit` characters, and everything from `floor` on however much that is.
  retain({ limit = LOG_MAX_CHARS, floor = Infinity } = {}) {
    this.#limit = limit;
    this.#floor = floor;
    this.#trim();
  }

  append(bytes) {
    const s = this.#decoder.write(bytes);
    for (let i = 0; i < s.length;) i = this.#step(s, i);
  }

  // The text in [from, to); `missed` when part of it was already discarded.
  read(from, to = this.#end) {
    const start = Math.max(from, this.start);
    const parts = [];
    for (let k = this.#chunks.length - 1; k >= 0; k--) {
      const { at, text } = this.#chunks[k];
      if (at + text.length <= start) break;
      if (at < to) parts.push(text.slice(Math.max(0, start - at), to - at));
    }
    return { text: parts.reverse().join(''), missed: from < start };
  }

  get abandonedScreen() { return this.#abandoned; }

  // The shell shows a prompt, so no full-screen program is in the foreground, also when one died
  // without leaving the alternate screen: what follows is ordinary output.
  promptShown() {
    if (this.#screens.at(-1)?.to !== null) return;
    this.#alternate(false);
    this.#abandoned = true;
  }

  // Where the full-screen program showing at `position` went full-screen; `position` itself when none did.
  screenFrom(position) {
    return this.#screens.findLast((s) => s.from <= position && (s.to === null || s.to >= position))?.from ?? position;
  }

  // [from, to) in order, as [{from, to, fullScreen}]: `fullScreen` where it was printed on the alternate screen.
  split(from, to) {
    const parts = [];
    let at = from;
    const add = (end, fullScreen) => {
      if (end > at) parts.push({ from: at, to: end, fullScreen });
      at = Math.max(at, end);
    };
    for (const s of this.#screens) {
      add(Math.min(s.from, to), false);
      add(Math.min(s.to ?? to, to), true);
    }
    add(to, false);
    return parts;
  }

  // The whole line around [from, to), as far as it is kept and printed.
  lineAround(from, to) {
    for (let span = 256; ; span *= 4) {
      const lo = Math.max(this.start, from - span);
      const hi = Math.min(this.#end, to + span);
      const before = this.read(lo, from).text;
      const after = this.read(to, hi).text;
      const nl = before.lastIndexOf('\n');
      const next = after.indexOf('\n');
      if ((nl < 0 && lo > this.start) || (next < 0 && hi < this.#end)) continue;
      return before.slice(nl + 1) + this.read(from, to).text + (next < 0 ? after : after.slice(0, next));
    }
  }

  // Handles what is at `i`; returns the index after it.
  #step(s, i) {
    if (this.#state === 'osc' || this.#state === 'string') return this.#inString(s, i);
    const ch = s[i];
    const c = s.charCodeAt(i);
    if (c < 0x20 || (c >= 0x7f && c <= 0x9f)) {
      this.#control(ch);
      return i + 1;
    }
    if (this.#state === 'ground') {
      PRINTABLE.lastIndex = i;
      const run = PRINTABLE.exec(s)[0];
      this.#breakAfterCr();
      this.#write(run);
      return i + run.length;
    }
    if (this.#state === 'esc') this.#escape(ch);
    else {
      if (c >= 0x40 || this.#seq.length < SEQ_MAX) this.#seq += ch;
      if (c >= 0x40) this.#csi();
    }
    return i + 1;
  }

  #inString(s, i) {
    STRING_END.lastIndex = i;
    const m = STRING_END.exec(s);
    // One character past the limit is kept, to tell a string that is too long.
    if (this.#state === 'osc') this.#seq += s.slice(i, Math.min(m ? m.index : s.length, i + OSC_MAX + 1 - this.#seq.length));
    if (!m) return s.length;
    if (m[0] === '\x1b') this.#enter('esc');
    else if (m[0] !== '\x07') this.#state = 'ground';
    else if (this.#state === 'osc') {
      this.#state = 'ground';
      if (this.#seq.length <= OSC_MAX) this.#onOsc(this.#seq, this.#end);
    }
    return m.index + 1;
  }

  #control(ch) {
    switch (ch) {
      case '\x1b': this.#enter('esc'); break;
      case '\x9b': this.#enter('csi'); break;
      case '\x9d': this.#enter('osc'); break;
      case '\x90': case '\x98': case '\x9e': case '\x9f': this.#enter('string'); break;
      case '\x18': case '\x1a': this.#state = 'ground'; break;
      case '\r': this.#cr = true; break;
      case '\n': case '\v': case '\f':
        this.#cr = false;
        this.#write('\n');
        break;
      case '\t':
        this.#breakAfterCr();
        this.#write('\t');
        break;
      default: // Backspace, bell and the rest print nothing.
    }
  }

  #enter(state) {
    this.#state = state;
    this.#seq = '';
  }

  #escape(ch) {
    if (this.#seq === '') {
      if (ch === '[') return this.#enter('csi');
      if (ch === ']') return this.#enter('osc');
      if ('PX^_'.includes(ch)) return this.#enter('string');
    }
    if (ch < '0') { this.#seq = ch; return; } // An intermediate: the final byte follows.
    this.#state = 'ground';
    if (this.#seq !== '') return;
    if (ch === 'c') this.#alternate(false); // A full reset.
    else if (ESC_MOVES.has(ch)) this.#breakLine();
  }

  #alternate(on) {
    this.#abandoned = false;
    const last = this.#screens.at(-1);
    if (on === (last?.to === null)) return;
    if (on) this.#screens.push({ from: this.#end, to: null });
    else if (last.from === this.#end) this.#screens.pop();
    else last.to = this.#end;
  }

  #csi() {
    const mode = /^\?([\d;]*)([hl])$/.exec(this.#seq);
    const m = /^([\d;:]*)(.)$/.exec(this.#seq);
    this.#state = 'ground';
    if (mode?.[1].split(';').some((n) => ALTERNATE_MODES.has(Number(n)))) this.#alternate(mode[2] === 'h');
    if (!m) return; // Private or with intermediates: no cursor move.
    if (m[2] === 'C' || m[2] === 'a') {
      this.#breakAfterCr();
      this.#write(' '.repeat(Math.min(Math.max(1, parseInt(m[1], 10) || 1), MAX_GAP)));
    } else if (CSI_MOVES.has(m[2])) this.#breakLine();
  }

  #breakAfterCr() {
    if (this.#cr) this.#breakLine();
  }

  // A newline, unless the output is already at the start of a line.
  #breakLine() {
    this.#cr = false;
    if (!this.#atLineStart) this.#write('\n');
  }

  #write(text) {
    const last = this.#chunks.at(-1);
    if (last && last.text.length + text.length <= CHUNK_CHARS) last.text += text;
    else {
      if (last) last.text = flat(last.text);
      this.#chunks.push({ at: this.#end, text });
    }
    this.#end += text.length;
    this.#atLineStart = text.endsWith('\n');
    this.#trim();
  }

  #trim() {
    this.#start = Math.max(this.#start, Math.min(this.#end - this.#limit, this.#floor));
    let gone = 0;
    while (gone < this.#chunks.length && this.#chunks[gone].at + this.#chunks[gone].text.length <= this.#start) gone++;
    // One splice: a release can drop thousands.
    if (gone > 0) this.#chunks.splice(0, gone);
    while (this.#screens.length > 0 && (this.#screens[0].to ?? Infinity) <= this.#start) this.#screens.shift();
  }
}
