// Keeps the page's terminal from answering programs' queries: the backend does
// (docs/architecture.md → Who answers terminal queries).
import type { Terminal } from '@xterm/xterm';
import { isQueryReply } from '../../../shared/terminalInput.js';

// Queries that do nothing but ask, so the terminal need not see them. Swallowing
// them is the only way for a cursor-position reply: it can equal Shift+F3.
const ASKING_CSI = [
  { final: 'c' }, { prefix: '>', final: 'c' }, // device attributes
  { final: 'n' }, { prefix: '?', final: 'n' }, // status and cursor position
  { intermediates: '$', final: 'p' }, { prefix: '?', intermediates: '$', final: 'p' }, // modes
];
// Colours: the same sequence can also set one, so the terminal handles it and its reply is dropped.
const COLOR_OSC = [4, 10, 11, 12];

// Returns whether `data`, just handed to `onData`, is the terminal's reply to a
// query. A paste of the same bytes is not: nothing is being handled then.
export function silenceQueryReplies(term: Terminal): (data: string) => boolean {
  let handlingColor = false;
  for (const id of ASKING_CSI) term.parser.registerCsiHandler(id, () => true);
  term.parser.registerDcsHandler({ intermediates: '$', final: 'q' }, () => true);
  for (const osc of COLOR_OSC) {
    term.parser.registerOscHandler(osc, () => {
      // xterm's own handler runs, and replies, before this callback stack ends.
      handlingColor = true;
      queueMicrotask(() => { handlingColor = false; });
      return false;
    });
  }
  return (data) => handlingColor && isQueryReply(data);
}
