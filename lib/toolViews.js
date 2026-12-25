// The text view of each tool's result. Only this view is shortened; the JSON
// result is always complete.

// The most characters of a shell's text shown, from its end.
export const VIEW_MAX_CHARS = 16_000;

function tail(text, max = VIEW_MAX_CHARS) {
  if (text.length <= max) return text;
  return `[${text.length - max} earlier characters left out]\n${max > 0 ? text.slice(-max) : ''}`;
}

// How much of each text to show so that all fit in VIEW_MAX_CHARS: the short ones whole, the others alike.
function shares(texts) {
  const max = [];
  let left = VIEW_MAX_CHARS;
  [...texts.keys()].sort((a, b) => texts[a].length - texts[b].length).forEach((k, nth) => {
    max[k] = Math.min(texts[k].length, Math.floor(left / (texts.length - nth)));
    left -= max[k];
  });
  return max;
}

function stateText({ kind, code, signal, error }) {
  if (kind === 'exited') return signal ? `exited (signal ${signal})` : `exited (code ${code})`;
  return error ? `${kind}: ${error}` : kind;
}

const MISSED = 'Some of this output was already discarded.';
const block = (text, max) => (text === '' ? '(no text)' : `---\n${tail(text, max)}`);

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

const UNTRACKED = {
  unsupported: 'No command report from this shell (that takes a first prompt from bash 4.4 or zsh 4.3.17, or newer). Wait for text or quietMs, without command. If it has shown no prompt yet, a later wait with command and the same since can still work.',
  'program-running': 'The input went to a running program, not to the shell\'s prompt. Wait for text or quietMs, without command.',
  'user-typed': 'The user typed in this shell at the same time, so its commands cannot be told from yours. Read the output.',
  'other-input': 'Other agent input was not finished when this was typed, or followed it. Read the output.',
  'not-started': 'The shell has not run it: a quote or block may be open, or a `!` expansion failed. Read the screen; Ctrl+C clears the line.',
  'full-screen': 'The command opened a full-screen program. Use read_shell.',
};

const REASONS = {
  command: (r) => (r.commands.length === 1 ? 'The command finished.' : `${r.commands.length} commands finished.`),
  untracked: (r) => UNTRACKED[r.untracked],
  text: (r) => `Found ${JSON.stringify(r.match.text)} at position ${r.match.position}${r.match.beforeCall ? ', printed before this call' : ''}, in the line: ${tail(r.match.line)}`,
  quiet: () => 'The shell went quiet.',
  exit: () => 'The shell ended.',
  timeout: () => 'Timed out.',
};

// The finished commands, then the whole output unless they are the answer.
function waitBlocks({ reason, commands, output }) {
  if (reason !== 'command' && reason !== 'untracked') return [block(output)];
  const whole = reason === 'untracked' ? [output] : [];
  const max = shares([...commands.map((c) => c.output), ...whole]);
  return [
    ...commands.map((c, i) => `${c.exitCode === null ? 'Nothing ran.' : `Exit code ${c.exitCode}.`}\n${block(c.output, max[i])}`),
    ...whole.map((text) => block(text, max.at(-1))),
  ];
}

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
    ...waitBlocks(r),
  ].join('\n'),
  close_shell: (r) => `Closed ${r.shell}.`,
};
