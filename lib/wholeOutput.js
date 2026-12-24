// Cuts a program's output into pieces that end neither inside a character nor
// inside an escape sequence, so a page can attach between any two pieces
// (docs/architecture.md → Session lifecycle). Follows xterm's parser. For
// well-formed output this delays nothing visible; in malformed output, a control
// character inside an unfinished sequence, and an OSC or DCS ended by a bare
// ESC, take effect only once the sequence completes.

// A sequence longer than this is dropped whole. Those that carry data the
// terminal does not show (images, clipboard) reach such a length.
export const SEQUENCE_MAX_BYTES = 1024 * 1024;

const NONE = Buffer.alloc(0);
// Stands for every printable character past ASCII, as in xterm's transition table.
const NON_ASCII = 0xa0;

const isControl = (c) => c < 0x20 || c === 0x7f;
const isIntermediate = (c) => c >= 0x20 && c < 0x30;
const isPrefix = (c) => c >= 0x3c && c < 0x40;
const isParam = (c) => c >= 0x30 && c < 0x40;

// The header of a CSI or DCS sequence: the state after `c`, or null once its final byte came.
function inHeader(state, c) {
  if (isControl(c)) return state;
  if (state.endsWith('Ignore')) return c >= 0x40 && c < 0x7f ? null : state;
  const kind = state.slice(0, 3);
  if (isIntermediate(c)) return `${kind}Intermediate`;
  if (isParam(c)) return state === `${kind}Intermediate` || (state === `${kind}Param` && isPrefix(c)) ? `${kind}Ignore` : `${kind}Param`;
  return null;
}

// The parser state after the character `c`; `ground` is outside any sequence.
function next(state, c) {
  if (c === 0x1b) return 'escape';
  if (c === 0x18 || c === 0x1a) return 'ground';
  if (c >= 0x80 && c < NON_ASCII) {
    if (c === 0x9b) return 'csiEntry';
    if (c === 0x9d) return 'osc';
    if (c === 0x90) return 'dcsEntry';
    return c === 0x98 || c === 0x9e || c === 0x9f ? 'string' : 'ground';
  }
  switch (state) {
    case 'ground': return 'ground';
    case 'escape':
      if (c === 0x5b) return 'csiEntry';
      if (c === 0x5d) return 'osc';
      if (c === 0x50) return 'dcsEntry';
      if (c === 0x58 || c === 0x5e || c === 0x5f) return 'string';
      // falls through
    case 'escapeIntermediate':
      if (isControl(c)) return state;
      return isIntermediate(c) ? 'escapeIntermediate' : 'ground';
    case 'osc': return c === 0x07 ? 'ground' : 'osc';
    case 'string': return c === NON_ASCII ? 'ground' : 'string';
    case 'dcsBody': return 'dcsBody';
    default: {
      const after = inHeader(state, c);
      if (state.startsWith('csi')) return after ?? 'ground';
      if (after === 'dcsIgnore') return 'dcsBody';
      return after ?? (c === NON_ASCII ? 'ground' : 'dcsBody');
    }
  }
}

const sequenceLength = (lead) => (lead < 0xc0 || lead >= 0xf8 ? 1 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4);

// How many bytes of `buf` come before a last character that is not complete yet.
export function wholeCharacters(buf) {
  for (let back = 1; back <= 3 && back <= buf.length; back++) {
    const b = buf[buf.length - back];
    if ((b & 0xc0) === 0x80) continue;
    return sequenceLength(b) > back ? buf.length - back : buf.length;
  }
  return buf.length;
}

// The multi-byte character at `i`: its length, and its code as `next` takes it (null for bytes xterm skips).
function decode(buf, i) {
  const n = sequenceLength(buf[i]);
  if (n === 1) return { n, c: null };
  let cp = buf[i] & (0xff >> (n + 1));
  for (let k = 1; k < n; k++) {
    if ((buf[i + k] & 0xc0) !== 0x80) return { n: k, c: null };
    cp = (cp << 6) | (buf[i + k] & 0x3f);
  }
  const valid = n === 2 ? cp >= 0x80 : n === 3 ? cp >= 0x800 && (cp < 0xd800 || cp > 0xdfff) && cp !== 0xfeff : cp >= 0x10000 && cp <= 0x10ffff;
  return { n, c: valid ? Math.min(cp, NON_ASCII) : null };
}

export class WholeOutput {
  #state = 'ground';
  // The start of a character that is not complete.
  #character = NONE;
  // The unfinished sequence so far; null once it is too long and will be dropped.
  #sequence = [];
  #sequenceBytes = 0;

  // Takes the next output; returns what can be passed on, possibly nothing.
  push(bytes) {
    const all = this.#character.length ? Buffer.concat([this.#character, bytes]) : bytes;
    const end = wholeCharacters(all);
    this.#character = Buffer.from(all.subarray(end));
    const out = [];
    // Where the text or sequence being read starts.
    let from = 0;
    for (let i = 0; i < end;) {
      let n = 1;
      let c = all[i];
      if (c < 0x80 && c !== 0x1b && this.#state === 'ground') { i++; continue; } // Plain text: the common case.
      if (c >= 0x80) ({ n, c } = decode(all, i));
      if (c !== null) {
        const state = next(this.#state, c);
        if (this.#state === 'ground' && state !== 'ground') {
          out.push(all.subarray(from, i));
          from = i;
        } else if (this.#state !== 'ground' && state === 'ground') {
          this.#hold(all.subarray(from, i + n));
          out.push(...this.#release());
          from = i + n;
        } else if (this.#sequence === null && c === 0x1b) {
          // A new sequence cuts off the one being dropped.
          this.#release();
          from = i;
        }
        this.#state = state;
      }
      i += n;
    }
    const rest = all.subarray(from, end);
    if (this.#state === 'ground') out.push(rest);
    else this.#hold(rest);
    const parts = out.filter((b) => b.length > 0);
    return parts.length === 1 ? parts[0] : Buffer.concat(parts);
  }

  #hold(bytes) {
    if (this.#sequence === null) return;
    this.#sequenceBytes += bytes.length;
    if (this.#sequenceBytes > SEQUENCE_MAX_BYTES) this.#sequence = null;
    else this.#sequence.push(Buffer.from(bytes));
  }

  #release() {
    const held = this.#sequence ?? [];
    this.#sequence = [];
    this.#sequenceBytes = 0;
    return held;
  }
}
