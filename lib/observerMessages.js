// The messages an observer gets (docs/observing.md → Messages): their text, and
// for each which ranges of output it showed, which the observer has then consumed.
import { RECENT_MAX_CHARS, outputBlock, screenBlock, screenCut, stateText } from './toolViews.js';

// The most characters of a shortened report's last lines, and the most entries of one list in a report.
export const REPORT_TAIL_CHARS = 1000;
export const REPORT_ITEMS_MAX = 50;
const HEADER = 'Automatic message from Code Terminal, not from the user.';

export const noticeText = (shell, { from, to }) => `${HEADER} Your read buffer for shell \`${shell}\` is full: positions ${from} to ${to} are waiting to be consumed. The terminal is paused until then.`;

export const messageText = (blocks) => [`${HEADER} What follows each --- line is terminal output.`, ...blocks].join('\n\n');

const nameOf = (session) => {
  const label = [session.name, session.title].filter(Boolean).join(' · ');
  return `Shell \`${session.id}\`${label ? ` (${label})` : ''}`;
};
const rangeText = ({ from, to }) => `${from} to ${to}`;

// `ranges` as one list, the earlier ones of a long list counted only.
function rangeList(ranges) {
  const earlier = ranges.slice(0, -REPORT_ITEMS_MAX);
  const counted = earlier.length ? [`${earlier.length} ranges between ${earlier[0].from} and ${earlier.at(-1).to}`] : [];
  return [...counted, ...ranges.slice(-REPORT_ITEMS_MAX).map(rangeText)].join(', ');
}

function exitLines(commands) {
  const earlier = commands.slice(0, -REPORT_ITEMS_MAX);
  return [
    ...(earlier.length ? [`Exit codes of ${earlier.length} earlier commands left out, at positions ${earlier[0].from} to ${earlier.at(-1).to}.`] : []),
    ...commands.slice(-REPORT_ITEMS_MAX).map((c) => `Exit code ${c.exitCode}, output at positions ${c.from} to ${c.to}.`),
  ];
}

const ranLine = (part) => `Positions ${rangeText(part)}: a full-screen program ran.`;

// Where the last lines of `text` start: at most REPORT_TAIL_CHARS from its end, at a line start when there is one.
function tailStart(text) {
  const cut = Math.max(0, text.length - REPORT_TAIL_CHARS);
  if (cut === 0 || text[cut - 1] === '\n') return cut;
  const newline = text.indexOf('\n', cut);
  return newline >= 0 && newline < text.length - 1 ? newline + 1 : cut;
}

// The output in `gaps`: all of it when it is short, else the end of its last part.
// What a full-screen program printed is named, not shown: its fragments read as if
// someone had typed them. `gone` follows the ranges left out. Returns {lines, shown},
// with `shown` as [from, to] pairs.
function outputLines(log, gaps, gone = '') {
  let parts = gaps.flatMap(([from, to]) => log.split(Math.max(from, log.start), to));
  const uncounted = parts.filter((p) => p.fullScreen).slice(0, -REPORT_ITEMS_MAX);
  parts = parts.filter((p) => !uncounted.includes(p));
  const lines = uncounted.length ? [`${uncounted.length} full-screen programs ran between positions ${uncounted[0].from} and ${uncounted.at(-1).to}.`] : [];
  const texts = parts.filter((p) => !p.fullScreen);
  const total = texts.reduce((n, p) => n + p.to - p.from, 0);
  if (total <= RECENT_MAX_CHARS) {
    for (const p of parts) {
      if (p.fullScreen) lines.push(ranLine(p));
      else lines.push(`Positions ${rangeText(p)}:`, outputBlock(log.read(p.from, p.to).text, Infinity));
    }
    return { lines, shown: texts.map((p) => [p.from, p.to]) };
  }
  const last = texts.at(-1);
  const text = log.read(last.from, last.to).text;
  const cut = tailStart(text);
  const left = [...texts.slice(0, -1), ...(cut > 0 ? [{ from: last.from, to: last.from + cut }] : [])];
  const ran = parts.filter((p) => p.fullScreen);
  lines.push(
    ...ran.filter((p) => p.from < last.from).map(ranLine),
    `Positions ${texts[0].from} to ${last.to}, ${total} characters. Not shown: ${rangeList(left)}${gone}. The last lines:`,
    outputBlock(text.slice(cut), Infinity),
    ...ran.filter((p) => p.from > last.from).map(ranLine),
  );
  return { lines, shown: [[last.from + cut, last.to]] };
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

// News of a shell that shows a full-screen program: its `screen` at `position`,
// which holds what was printed from `from` on, and the output in `gaps` before that.
export function screenNews({ session, screen, from, position, gaps }) {
  const before = outputLines(session.output, gaps);
  const head = [`${nameOf(session)}, ${stateText(session.state)}: full-screen program.`, ...before.lines].join('\n');
  return {
    text: `${head}${before.lines.length ? '\n' : ' '}Its screen at position ${position}:\n${screenBlock(screen)}`,
    shown: [...before.shown, ...(screenCut(screen) ? [] : [[from, position]])],
  };
}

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
