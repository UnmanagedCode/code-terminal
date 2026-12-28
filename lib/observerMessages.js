// The messages an observer gets (docs/observing.md → Messages): what happened and
// at which output positions, never the output itself.
import { stateText } from './toolViews.js';

// The most entries of one list in a message.
export const REPORT_ITEMS_MAX = 50;
const HEADER = 'Automatic message from Code Terminal, not from the user.';
const FRAGMENTS = ' Part of it was drawn by a full-screen program and reads as fragments.';

export const noticeText = (shell, { from, to }) => `${HEADER} Your read buffer for shell \`${shell}\` is full: positions ${from} to ${to} are waiting to be consumed. The terminal is paused until then.`;

export const messageText = (blocks) => [`${HEADER} It consumed nothing: read_shell with since and until returns the output at the positions below.`, ...blocks].join('\n\n');

const rangeText = (from, to) => `${from} to ${to}`;

// `gaps` in words, the earlier ones of a long list as one.
function rangeList(gaps) {
  const earlier = gaps.slice(0, -REPORT_ITEMS_MAX);
  return [
    ...(earlier.length ? [`${rangeText(earlier[0][0], earlier.at(-1)[1])} (in part)`] : []),
    ...gaps.slice(-REPORT_ITEMS_MAX).map(([from, to]) => rangeText(from, to)),
  ].join(', ');
}

function positions(log, gaps) {
  const drawn = gaps.some(([from, to]) => log.fullScreenIn(from, to));
  return `positions ${rangeList(gaps)}.${drawn ? FRAGMENTS : ''}`;
}

function exitLines(commands) {
  const earlier = commands.slice(0, -REPORT_ITEMS_MAX);
  return [
    ...(earlier.length ? [`Exit codes of ${earlier.length} earlier commands left out, at positions ${earlier[0].from} to ${earlier.at(-1).to}.`] : []),
    ...commands.slice(-REPORT_ITEMS_MAX).map((c) => `Exit code ${c.exitCode}, output at positions ${c.from} to ${c.to}.`),
  ];
}

// The exit codes of `commands`, then where the output in `gaps` stands.
function report(log, gaps, commands) {
  const rest = gaps.length ? [`All new output: ${positions(log, gaps)}`] : commands.length ? ['No new output.'] : [];
  return [...exitLines(commands), ...rest];
}

// News of a running shell: its finished `commands` (none when new output is the news) and the output
// in `gaps`. `screenGaps`: the output not told yet of the full-screen program that shows, apart from `gaps`.
export function newsBlock({ session, gaps, commands, screenGaps = [] }) {
  const shell = `Shell \`${session.id}\`${session.name ? ` (${session.name})` : ''}`;
  const log = session.output;
  if (commands.length) {
    const what = `${commands.length} ${commands.length === 1 ? 'command' : 'commands'} finished.`;
    return [`${shell}: ${what}`, ...report(log, gaps, commands)].join('\n');
  }
  if (!screenGaps.length) return `${shell}: new output at ${positions(log, gaps)}`;
  return [
    `${shell}: a full-screen program has new output at positions ${rangeList(screenGaps)}. That reads as fragments: read_shell without since returns its screen while it shows.`,
    ...(gaps.length ? [`New output before it: ${positions(log, gaps)}`] : []),
  ].join('\n');
}

// Why observing ended. `session`, `gaps`, `commands` and `position` are as they
// were then; `closed`: the pane is gone by now, and with it what was not read.
export function endedBlock({ why, session, gaps, commands, position, closed }) {
  const shell = `Shell \`${session.id}\``;
  if (why === 'stopped') return `${shell}: the user stopped your observing. Output after position ${position} was not reported.`;
  if (why === 'private') return `${shell} is private now, which ended your observing.`;
  if (why === 'unsupported') return `${shell} cannot report finished commands, which ended your observing. wake: "output" works in it.`;
  const head = `${shell} has ended: ${stateText(session.state)}. Your observing ended with it.`;
  // Made private since: nothing more about it.
  if (session.access === 'private') return head;
  const rest = closed ? [...exitLines(commands), 'It was closed: output you have not read is gone.'] : report(session.output, gaps, commands);
  return [head, ...rest].join('\n');
}
