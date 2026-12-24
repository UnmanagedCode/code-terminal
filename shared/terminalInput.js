// What the bytes a terminal sends mean: shared by the page, which produces
// them, and the backend, which types for agents and watches what the user types.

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

const QUERY_REPLIES = [
  /^\x1b\[[?>][\d;]*c$/, // device attributes (DA1, DA2)
  /^\x1b\[0n$/, // device status
  // Cursor position. Modified F3 is `CSI 1 ; <modifier> R`, so that shape is left to the key.
  /^\x1b\[(?!1;(?:[2-9]|1[0-6])R)\d+;\d+R$/,
  /^\x1b\[\?\d+;\d+R$/, // private cursor position
  /^\x1b\[\??\d+;\d+\$y$/, // mode report (DECRQM)
  /^\x1bP[01]\$r[^\x1b]*\x1b\\$/, // status string (DECRQSS)
  /^\x1b\](?:4;\d+|1[012]);rgb:[\da-f]+\/[\da-f]+\/[\da-f]+\x1b\\$/, // colour (OSC 4/10/11/12)
];

// Whether `data`, one whole message from a terminal, answers a program's query
// and cannot be a key.
export const isQueryReply = (data) => QUERY_REPLIES.some((re) => re.test(data));

// Whether `data`, one whole message, is a mouse report (SGR, or X10 bytes as
// latin1) or a focus report.
export const isPointerOrFocusReport = (data) => /^\x1b\[(?:<\d+;\d+;\d+[Mm]|M[\s\S]{3}|[IO])$/.test(data);
