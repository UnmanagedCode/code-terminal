// The text view of each tool's result (docs/agent-shells.md → What a result
// shows). Only this view is shortened; the JSON result is always complete.

// The most characters of a shell's text shown, from its end: of a screen and of
// anything `read_shell` returns, and of the output `type_shell` and `wait_shell` return.
export const VIEW_MAX_CHARS = 16_000;
export const RECENT_MAX_CHARS = 4000;
// Fewer identical rows than this are shown as they are.
const RUN_MIN = 3;

// Where to get what is left out.
const ALL = 'read_shell from run_code returns all';
const more = (since) => `read_shell with since ${since} shows more`;

function tail(text, max, where) {
  if (text.length <= max) return text;
  return `[${text.length - max} earlier characters left out: ${where}]\n${max > 0 ? text.slice(-max) : ''}`;
}

// How much of each text to show so that all fit in RECENT_MAX_CHARS: the short ones whole, the others alike.
function shares(texts) {
  const max = [];
  let left = RECENT_MAX_CHARS;
  [...texts.keys()].sort((a, b) => texts[a].length - texts[b].length).forEach((k, nth) => {
    max[k] = Math.min(texts[k].length, Math.floor(left / (texts.length - nth)));
    left -= max[k];
  });
  return max;
}

// What this view writes between a screen's rows.
const MARKER = /^(?:--- screen|\[(?:rows \d+-\d+|\d+ lines): .*\]|\[\d+ earlier characters left out: .*\])$/s;

// `rows` with each run of identical ones as `marker(first, last, what)`, counted
// from 0. A row that reads like a marker goes into one of its own, so every line of
// the view that looks like a marker is one.
function collapse(rows, marker) {
  const out = [];
  for (let i = 0; i < rows.length;) {
    let end = i + 1;
    while (end < rows.length && rows[end] === rows[i]) end++;
    // A row that reads `empty` would look like an empty one.
    if ((end - i < RUN_MIN && !MARKER.test(rows[i])) || rows[i] === 'empty') out.push(...rows.slice(i, end));
    else out.push(marker(i, end - 1, rows[i] || 'empty'));
    i = end;
  }
  return out;
}

function screenBlock({ text, scrollback }) {
  const lines = text.split('\n');
  const rows = collapse(lines.slice(scrollback), (a, b, what) => `[rows ${a + 1}-${b + 1}: ${what}]`);
  if (scrollback === 0) return `---\n${tail(rows.join('\n'), VIEW_MAX_CHARS, ALL)}`;
  const above = collapse(lines.slice(0, scrollback), (a, b, what) => `[${b - a + 1} lines: ${what}]`);
  return `--- scrollback, ${scrollback} lines\n${tail([...above, '--- screen', ...rows].join('\n'), VIEW_MAX_CHARS, ALL)}`;
}

const outputBlock = (text, max, where) => (text === '' ? '(no text)' : `---\n${tail(text, max, where)}`);

function stateText({ kind, code, signal, error }) {
  if (kind === 'exited') return signal ? `exited (signal ${signal})` : `exited (code ${code})`;
  return error ? `${kind}: ${error}` : kind;
}

const MISSED = 'Some of this output was already discarded.';

function shellText(s) {
  const where = s.worktree ? `${s.project}/${s.worktree}` : s.project;
  if (s.access === 'private') return `${s.shell}: shell ${s.number} in ${where}, private\n  ${s.link}`;
  const label = [s.name, s.title].filter(Boolean).join(' · ');
  return [
    `${s.shell}: shell ${s.number} in ${where}${label ? ` (${label})` : ''}, ${stateText(s.state)}, access ${s.access}, opened by ${s.openedBy === 'agent' ? 'an agent' : 'the user'}, position ${s.position}`,
    ...(s.userLine ? ['  The user has typed at its prompt, which blocks type_shell.'] : []),
    `  ${s.link}`,
  ].join('\n');
}

const UNTRACKED = {
  unsupported: 'No command report from this shell (that takes a first prompt from bash 4.4 or zsh 4.3.17, or newer). Wait for text or quietMs, without command. If it has shown no prompt yet, a later wait with command and the same since can still work.',
  'program-running': 'The input went to a running program, not to the shell\'s prompt. Wait for text or quietMs, without command.',
  'user-typed': 'The user typed in this shell at the same time, so its commands cannot be told from yours. Read the output.',
  'other-input': 'Other agent input was not finished when this was typed, or followed it. Read the output.',
  'not-started': 'The shell has not run it: a quote or block may be open, or a `!` expansion failed. Read the screen; Ctrl+C clears the line.',
  'full-screen': 'The command opened a full-screen program; it may still be drawing.',
};
// Those that `type_shell` explains: the others are plain from what it shows.
const EXPLAINED = ['user-typed', 'other-input', 'not-started'];

const ranText = ({ exitCode }) => (exitCode === null ? 'Nothing ran.' : `Exit code ${exitCode}.`);

// A lower bound of where the matched line starts, so that a read from there holds all of it.
const lineStart = ({ text, line, position }) => Math.max(0, position - Math.max(0, line.lastIndexOf(text)));

const REASONS = {
  command: (r) => (r.commands.length === 1 ? ranText(r.commands[0]) : `${r.commands.length} commands finished.`),
  untracked: (r) => UNTRACKED[r.untracked],
  text: (r) => `Found ${JSON.stringify(r.match.text)} at position ${r.match.position}${r.match.beforeCall ? ', printed before this call' : ''}, in the line: ${tail(r.match.line, RECENT_MAX_CHARS, more(lineStart(r.match)))}`,
  quiet: () => 'The shell went quiet.',
  exit: () => 'The shell ended.',
  timeout: () => 'Timed out.',
};

const LOOK = ' Look at what it shows before you type on.';
// Why a sequence of steps stopped early.
const STOPPED = {
  exit: 'the shell ended.',
  access: 'the user no longer lets agents type in this shell.',
  'user-typed': `the user typed in this shell.${LOOK}`,
  'other-input': `another agent call typed in this shell.${LOOK}`,
  timeout: `the time was up.${LOOK}`,
};
const stoppedText = ({ sent, unsent, reason }) => `Typed ${sent} of ${sent + unsent} steps, then stopped: ${STOPPED[reason]}`;

// Where the shell stands, and how to read the block that follows. `since` is given
// when a later wait can take it.
const whereText = (r, since = null) => `${stateText(r.state)}, position ${r.position}${since === null ? '' : `, since ${since}`}${r.fullScreen ? ', full-screen program' : ''}`
  + `${r.cursor ? `, ${r.rows} rows, cursor at row ${r.cursor.row}, column ${r.cursor.col}` : ''}`;

// The finished commands and what the shell shows. Their outputs stand for the
// whole one when they are the answer; beside a screen only their exit codes count.
function resultBlocks(r) {
  const { reason, commands, view } = r;
  const answered = reason === 'command';
  const codes = commands.length && !(answered && commands.length === 1) ? [commands.map(ranText).join(' ')] : [];
  if (view === 'screen') return [...codes, screenBlock(r)];
  const where = more(r.from);
  if (!answered && reason !== 'untracked') return [...codes, outputBlock(r.text, RECENT_MAX_CHARS, where)];
  const whole = answered ? [] : [r.text];
  const max = shares([...commands.map((c) => c.output), ...whole]);
  return [
    ...commands.map((c, i) => `${codes.length ? `${ranText(c)}\n` : ''}${outputBlock(c.output, max[i], where)}`),
    ...whole.map((text) => outputBlock(text, max.at(-1), where)),
  ];
}

export const VIEWS = {
  list_shells: ({ shells }) => (shells.length ? shells.map(shellText).join('\n') : 'No shells.'),
  open_shell: shellText,
  read_shell: (r) => [
    `${r.view === 'screen' ? 'Screen' : 'Output'} of ${r.shell}${r.title ? ` (${r.title})` : ''}, ${whereText(r)}`,
    ...(r.missed ? [MISSED] : []),
    r.view === 'screen' ? screenBlock(r) : outputBlock(r.text, VIEW_MAX_CHARS, ALL),
  ].join('\n'),
  type_shell: (r) => [
    `${r.unsent ? stoppedText(r) : REASONS[r.reason](r)} ${r.shell}: ${whereText(r, ['command', 'exit'].includes(r.reason) ? null : r.since)}`,
    ...(r.running ? ['Still running. To wait for its end: wait_shell with command: true and this since.'] : []),
    ...(!r.unsent && EXPLAINED.includes(r.untracked) ? [UNTRACKED[r.untracked]] : []),
    ...(r.missed ? [MISSED] : []),
    ...resultBlocks(r),
  ].join('\n'),
  wait_shell: (r) => [
    // A matched line ends its own line, so that nothing reads as part of it.
    `${REASONS[r.reason](r)}${r.reason === 'text' ? '\n' : ' '}${r.shell}: ${whereText(r)}`,
    ...(r.alreadyOnScreen ? ['A wanted text was already on the screen when the wait began.'] : []),
    ...(r.missed ? [MISSED] : []),
    ...resultBlocks(r),
  ].join('\n'),
  close_shell: (r) => `Closed ${r.shell}.`,
};
