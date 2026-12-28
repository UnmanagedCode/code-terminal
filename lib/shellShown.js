// What a shell shows, as the tools give it: its screen, or its output from a
// position on (docs/agent-shells.md → What a result shows).

// `from`: where the output of interest starts; null for the screen alone. `view`:
// 'screen' or 'output'; omitted, the screen while a full-screen program shows, else
// the output. `until`: a position the output ends at instead of the newest. The
// caller checks access after this: the user can lower it meanwhile.
export async function shown(session, { from = null, view, lines, until } = {}) {
  const log = session.output;
  // Noted before the flush, so the screen is never older than the position.
  const position = Math.min(until ?? log.end, log.end);
  const screen = await session.flush(() => session.screen(lines));
  const { fullScreen } = screen;
  if ((view ?? (fullScreen ? 'screen' : 'output')) === 'screen') {
    const { text, cursor, rows, scrollback } = screen;
    return { view: 'screen', text, from: null, cursor, rows, scrollback, fullScreen, position, missed: false };
  }
  const { text, missed } = log.read(from, position);
  const start = Math.max(from, log.start);
  // Past `position` when all that was asked for is discarded.
  return { view: 'output', text, from: start, cursor: null, rows: null, scrollback: null, fullScreen, position: Math.max(position, start), missed };
}
