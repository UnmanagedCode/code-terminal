// What a shell shows, as the tools give it: its screen, or its output from a
// position on (docs/agent-shells.md → What a result shows).

// `from`: where the output of interest starts; null for the screen alone. `view`:
// 'screen' or 'output'; omitted, the screen while a full-screen program shows, else
// the output. The caller checks access after this: the user can lower it meanwhile.
export async function shown(session, { from = null, view, lines } = {}) {
  const log = session.output;
  // Noted before the flush, so the screen is never older than the position.
  const position = log.end;
  const screen = await session.flush(() => session.screen(lines));
  const { fullScreen } = screen;
  if ((view ?? (fullScreen ? 'screen' : 'output')) === 'screen') {
    const { text, cursor, rows, scrollback } = screen;
    return { view: 'screen', text, from: null, cursor, rows, scrollback, fullScreen, position, missed: false };
  }
  const { text, missed } = log.read(from, position);
  return { view: 'output', text, from: Math.max(from, log.start), cursor: null, rows: null, scrollback: null, fullScreen, position, missed };
}
