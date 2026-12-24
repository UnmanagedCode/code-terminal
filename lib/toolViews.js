// The text view of each tool's result. Only this view is shortened; the JSON
// result is always complete.

// The most characters of a shell's text shown, from its end.
export const VIEW_MAX_CHARS = 16_000;

function tail(text) {
  if (text.length <= VIEW_MAX_CHARS) return text;
  return `[${text.length - VIEW_MAX_CHARS} earlier characters left out]\n${text.slice(-VIEW_MAX_CHARS)}`;
}

function stateText({ kind, code, signal, error }) {
  if (kind === 'exited') return signal ? `exited (signal ${signal})` : `exited (code ${code})`;
  return error ? `${kind}: ${error}` : kind;
}

const MISSED = 'Some output after since was already discarded.';
const block = (text) => (text === '' ? '(no text)' : `---\n${tail(text)}`);

function shellText(s) {
  const where = s.worktree ? `${s.project}/${s.worktree}` : s.project;
  if (s.access === 'private') return `${s.shell}: shell ${s.number} in ${where}, private\n  ${s.link}`;
  const label = [s.name, s.title].filter(Boolean).join(' · ');
  return [
    `${s.shell}: shell ${s.number} in ${where}${label ? ` (${label})` : ''}, ${stateText(s.state)}, access ${s.access}, opened by ${s.openedBy === 'agent' ? 'an agent' : 'the user'}, position ${s.position}`,
    ...(s.userLine ? ['  The user has an unfinished line in it.'] : []),
    `  ${s.link}`,
  ].join('\n');
}

const REASONS = {
  text: (r) => `Found ${JSON.stringify(r.match.text)} at position ${r.match.position}${r.match.beforeCall ? ', printed before this call' : ''}, in the line: ${tail(r.match.line)}`,
  quiet: () => 'The shell went quiet.',
  exit: () => 'The shell ended.',
  timeout: () => 'Timed out.',
};

export const VIEWS = {
  list_shells: ({ shells }) => (shells.length ? shells.map(shellText).join('\n') : 'No shells.'),
  open_shell: shellText,
  read_shell: (r) => [
    `${r.view === 'screen' ? 'Screen' : 'Output'} of ${r.shell}${r.title ? ` (${r.title})` : ''}, ${stateText(r.state)}, position ${r.position}`
      + `${r.fullScreen ? ', full-screen program' : ''}${r.cursor ? `, cursor at row ${r.cursor.row}, column ${r.cursor.col}` : ''}`,
    ...(r.missed ? [MISSED] : []),
    block(r.text),
  ].join('\n'),
  type_shell: (r) => `Typed into ${r.shell}. Output from here on is after position ${r.position}.`,
  wait_shell: (r) => [
    REASONS[r.reason](r),
    `${r.shell}: ${stateText(r.state)}, position ${r.position}`,
    ...(r.alreadyOnScreen ? ['A wanted text was already on the screen when the wait began.'] : []),
    ...(r.missed ? [MISSED] : []),
    block(r.output),
  ].join('\n'),
  close_shell: (r) => `Closed ${r.shell}.`,
};
