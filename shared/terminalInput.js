// What the bytes a terminal sends mean: shared by the page, which produces
// them, and the backend, which types for agents.

// The byte Ctrl adds to a character; a character Ctrl does not change is returned as is.
export function ctrlChar(ch) {
  if (ch === ' ') return '\x00';
  if (ch === '?') return '\x7f';
  if (/^[a-zA-Z@[\\\]^_]$/.test(ch)) return String.fromCharCode(ch.charCodeAt(0) & 0x1f);
  return ch;
}

// A cursor key by its final byte (A up, B down, C right, D left, H home, F end),
// following the application-cursor mode (DECCKM).
export const cursorKeySequence = (final, appCursor) => `${appCursor ? '\x1bO' : '\x1b['}${final}`;
