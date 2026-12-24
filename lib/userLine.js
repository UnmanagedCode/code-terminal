// Whether the user has an unfinished line in a shell (docs/agent-shells.md →
// The user-line rule). Fed only with what the browser sends. Holds a count,
// never the characters.
import { isPointerOrFocusReport, isQueryReply } from '../shared/terminalInput.js';

// Keys pressed this recently when a full-screen program ends may have been meant for the shell.
export const TYPE_AHEAD_MS = 1000;

const UNKNOWN = null;
const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';
// One key that starts with Escape: CSI, SS3, Alt+character, or Escape alone.
const ESCAPE_KEY = /\x1b(?:\[[0-?]*[ -/]*[@-~]|O[\s\S]|[\s\S])?/y;
// Keys that leave the line as it is: Ctrl+D, Z, \, L, S, Q, G.
const NEUTRAL = new Set(['\x04', '\x1a', '\x1c', '\x0c', '\x13', '\x11', '\x07']);

export class UserLine {
  // Characters on the line; 0 is no line, UNKNOWN is a line whose length cannot be told.
  #n = 0;
  // Ctrl+V was pressed: the next key is taken literally.
  #literal = false;
  // When the last key was pressed, and the one before it.
  #lastKey = -Infinity;
  #keyBefore = -Infinity;
  // An Enter or Ctrl+C closed the line, in the message being fed.
  #submitted = false;
  #now;

  constructor(now = () => performance.now()) { this.#now = now; }

  get open() { return this.#n !== 0; }

  // `data`: one binary message from the browser. Returns whether it held a key
  // press, and whether an Enter or Ctrl+C in it closed the line.
  feed(data) {
    const s = data.toString('latin1');
    if (isQueryReply(s) || isPointerOrFocusReport(s)) return { keys: false, submitted: false };
    this.#submitted = false;
    for (let i = 0; i < s.length;) i += this.#key(s, i);
    return { keys: s.length > 0, submitted: this.#submitted };
  }

  // The program left the alternate screen. One recent key is taken as the one
  // that ended the program; more may be type-ahead for the shell.
  leftFullScreen() {
    if (this.#now() - this.#keyBefore <= TYPE_AHEAD_MS) return;
    this.#n = 0;
    this.#literal = false;
  }

  // Takes the key at `i`; returns its length.
  #key(s, i) {
    this.#pressed();
    const ch = s[i];
    const quoted = this.#literal;
    this.#literal = false;
    if (quoted) this.#n = UNKNOWN;
    if (s.startsWith(PASTE_START, i)) return this.#paste(s, i);
    if (ch === '\x1b') {
      this.#n = UNKNOWN;
      ESCAPE_KEY.lastIndex = i;
      return ESCAPE_KEY.exec(s)[0].length;
    }
    if (quoted) return 1;
    if (ch === '\r' || ch === '\n' || ch === '\x03') {
      this.#n = 0;
      this.#submitted = true;
    }    else if (ch === '\x7f') { if (this.#n !== UNKNOWN) this.#n = Math.max(0, this.#n - 1); }
    else if (ch === '\x15') { if (this.#n !== UNKNOWN) this.#n = 0; }
    else if (ch >= ' ' && ch <= '~') { if (this.#n !== UNKNOWN) this.#n++; }
    else if (!NEUTRAL.has(ch)) {
      this.#n = UNKNOWN;
      this.#literal = ch === '\x16';
    }
    return 1;
  }

  // The page sends a paste as one message. Its newlines do not submit.
  #paste(s, i) {
    const from = i + PASTE_START.length;
    const end = s.indexOf(PASTE_END, from);
    if (end !== from) {
      this.#n = UNKNOWN;
      this.#pressed(); // A paste never ends a program, so it counts as more than one key.
    }
    return (end < 0 ? s.length : end + PASTE_END.length) - i;
  }

  #pressed() {
    this.#keyBefore = this.#lastKey;
    this.#lastKey = this.#now();
  }
}
