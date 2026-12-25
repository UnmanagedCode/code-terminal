// Keeps the page's terminal from answering programs' queries: the backend does
// (docs/architecture.md → Who answers terminal queries).
import type { Terminal } from '@xterm/xterm';

// Queries that do nothing but ask, so the terminal need not see them. Swallowing
// them is the only way for a cursor-position reply: it can equal Shift+F3.
const ASKING_CSI = [
  { final: 'c' }, { prefix: '>', final: 'c' }, // device attributes
  { final: 'n' }, { prefix: '?', final: 'n' }, // status and cursor position
  { intermediates: '$', final: 'p' }, { prefix: '?', intermediates: '$', final: 'p' }, // modes
];
// A colour sequence with a `?` value asks; one that both sets and asks does not set the colour in the page either.
const COLOR_OSC = [4, 10, 11, 12];

export function silenceQueryReplies(term: Terminal): void {
  for (const id of ASKING_CSI) term.parser.registerCsiHandler(id, () => true);
  term.parser.registerDcsHandler({ intermediates: '$', final: 'q' }, () => true);
  for (const osc of COLOR_OSC) term.parser.registerOscHandler(osc, (data) => data.split(';').includes('?'));
}
