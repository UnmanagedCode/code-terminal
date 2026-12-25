// What a shell shows, as the tools give it: its screen, or its output from a
// position on (docs/agent-shells.md → What a result shows).

// `from`: where the output of interest starts; null for the screen alone. `view`:
// 'screen' or 'output'; omitted, a screen when the program draws one: it is
// full-screen, or moved the cursor to a place since `from`, or since the log
// counted `jumps` moves when the caller knows that. The caller checks access after
// this: the user can lower it meanwhile.
export async function shown(session, { from = null, view, lines, jumps } = {}) {
  const log = session.output;
  // Noted before the flush, so the screen is never older than the position.
  const position = log.end;
  const screen = await session.flush(() => session.screen(lines));
  const { fullScreen } = screen;
  const drew = jumps === undefined ? log.lastJump >= from : log.jumps > jumps;
  if ((view ?? (fullScreen || drew ? 'screen' : 'output')) === 'screen') {
    const { text, cursor, rows, scrollback } = screen;
    return { view: 'screen', text, from: null, cursor, rows, scrollback, fullScreen, position, missed: false };
  }
  const { text, missed } = log.read(from, position);
  return { view: 'output', text, from: Math.max(from, log.start), cursor: null, rows: null, scrollback: null, fullScreen, position, missed };
}
