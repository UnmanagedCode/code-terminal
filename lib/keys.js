// The key names `type_shell` takes, as the bytes a terminal sends for them.
import { ctrlChar, cursorKeySequence } from '../shared/terminalInput.js';

const LITERAL = {
  Enter: '\r', Tab: '\t', Escape: '\x1b', Backspace: '\x7f', Delete: '\x1b[3~', Space: ' ', PageUp: '\x1b[5~', PageDown: '\x1b[6~',
  F1: '\x1bOP', F2: '\x1bOQ', F3: '\x1bOR', F4: '\x1bOS', F5: '\x1b[15~', F6: '\x1b[17~',
  F7: '\x1b[18~', F8: '\x1b[19~', F9: '\x1b[20~', F10: '\x1b[21~', F11: '\x1b[23~', F12: '\x1b[24~',
};
const CURSOR = { Up: 'A', Down: 'B', Right: 'C', Left: 'D', Home: 'H', End: 'F' };

export const KEY_HELP = `${[...Object.keys(LITERAL), ...Object.keys(CURSOR)].join(' ')}, Ctrl+<letter or @[\\]^_>, Alt+<character>`;

// The bytes of key `name`, or null when there is no such key.
export function keyBytes(name, appCursor) {
  if (Object.hasOwn(LITERAL, name)) return LITERAL[name];
  if (Object.hasOwn(CURSOR, name)) return cursorKeySequence(CURSOR[name], appCursor);
  const ctrl = /^Ctrl\+([a-zA-Z@[\\\]^_])$/.exec(name);
  if (ctrl) return ctrlChar(ctrl[1]);
  const alt = /^Alt\+([^\p{Cc}\p{Cs}])$/u.exec(name);
  return alt ? `\x1b${alt[1]}` : null;
}
