// The messages an observer gets (docs/observing.md → Messages): their text, and
// for each which ranges of output it showed, which the observer has then consumed.
import { RECENT_MAX_CHARS, outputBlock, screenBlock, screenCut, stateText } from './toolViews.js';

// The most characters of a shortened report's last lines.
export const REPORT_TAIL_CHARS = 1000;
const HEADER = 'Automatic message from Code Terminal, not from the user.';

export const noticeText = (shell, { from, to }) => `${HEADER} Your read buffer for shell \`${shell}\` is full: positions ${from} to ${to} are waiting to be consumed. The terminal is paused until then.`;

export const messageText = (blocks) => [`${HEADER} What follows each --- line is terminal output.`, ...blocks].join('\n\n');

const nameOf = (session) => {
  const label = [session.name, session.title].filter(Boolean).join(' · ');
  return `Shell \`${session.id}\`${label ? ` (${label})` : ''}`;
};
const rangeText = ([from, to]) => `${from} to ${to}`;
const exitLines = (commands) => commands.map((c) => `Exit code ${c.exitCode}, output at positions ${c.from} to ${c.to}.`);

// Where the last lines of `text` start: at most REPORT_TAIL_CHARS from its end, at a line start when there is one.
function tailStart(text) {
  const cut = Math.max(0, text.length - REPORT_TAIL_CHARS);
  if (cut === 0 || text[cut - 1] === '\n') return cut;
  const newline = text.indexOf('\n', cut);
  return newline >= 0 && newline < text.length - 1 ? newline + 1 : cut;
}

// The output in `gaps`: all of it when it is short, else the end of the last gap.
// `gone` follows the ranges left out. Returns {lines, shown}.
function outputLines(log, gaps, gone = '') {
  const parts = gaps.map(([from, to]) => [Math.max(from, log.start), to]).filter(([from, to]) => from < to);
  const total = parts.reduce((n, [from, to]) => n + to - from, 0);
  if (total <= RECENT_MAX_CHARS) {
    return { lines: parts.flatMap((range) => [`Positions ${rangeText(range)}:`, outputBlock(log.read(...range).text, Infinity)]), shown: parts };
  }
  const [from, to] = parts.at(-1);
  const text = log.read(from, to).text;
  const cut = tailStart(text);
  const left = [...parts.slice(0, -1), ...(cut > 0 ? [[from, from + cut]] : [])];
  return {
    lines: [
      `Positions ${parts[0][0]} to ${to}, ${total} characters. Not shown: ${left.map(rangeText).join(', ')}${gone}. The last lines:`,
      outputBlock(text.slice(cut), Infinity),
    ],
    shown: [[from + cut, to]],
  };
}

function report(log, gaps, commands, gone) {
  const { lines, shown } = outputLines(log, gaps, gone);
  return { lines: [...exitLines(commands), ...(commands.length && !lines.length ? ['No other new output.'] : lines)], shown };
}

// News of a running shell: its finished `commands` (none when new output is the
// news) and the output in `gaps`. Returns {text, shown}.
export function newsBlock({ session, gaps, commands }) {
  const what = commands.length ? `${commands.length} ${commands.length === 1 ? 'command' : 'commands'} finished.` : 'new output.';
  const { lines, shown } = report(session.output, gaps, commands);
  return { text: [`${nameOf(session)}, ${stateText(session.state)}: ${what}`, ...lines].join('\n'), shown };
}

// News of a shell that shows a full-screen program: its `screen` at `position`.
export const screenNews = ({ session, screen, position }) => ({
  text: `${nameOf(session)}, ${stateText(session.state)}: full-screen program. Its screen at position ${position}:\n${screenBlock(screen)}`,
  shown: screenCut(screen) ? [] : [[0, position]],
});

// Why observing ended. `session`, `gaps`, `commands` and `position` are as they
// were then; `closed`: the pane is gone by now, and with it what is not shown.
export function endedBlock({ why, session, gaps, commands, position, closed }) {
  const shell = `Shell \`${session.id}\``;
  if (why === 'stopped') return `${shell}: the user stopped your observing. Output after position ${position} was not reported.`;
  if (why === 'private') return `${shell} is private now, which ended your observing.`;
  if (why === 'unsupported') return `${shell} cannot report finished commands, which ended your observing. wake: "output" works in it.`;
  const head = `${shell} has ended: ${stateText(session.state)}. Your observing ended with it.`;
  // Made private since: none of its text.
  if (session.access === 'private') return head;
  return [head, ...report(session.output, gaps, commands, closed ? ', discarded with the shell' : '').lines].join('\n');
}
