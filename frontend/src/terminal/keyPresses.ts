// Tells what the user enters from the reports the terminal sends by itself, by
// what the browser is handling at that moment and never by the bytes: a report
// can equal a key.
import type { Terminal } from '@xterm/xterm';

// xterm sends mouse and focus reports from these events, and nothing the user typed.
const REPORTING = new Set(['mousedown', 'mouseup', 'mousemove', 'wheel', 'focus', 'blur']);

// Call before `open()`. The function returned tells, inside `onData`, whether the user entered what is being sent.
export function watchKeyPresses(term: Terminal): () => boolean {
  // The terminal is handling `CSI ? … h`: turning focus reports on sends one at once.
  let settingMode = false;
  term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, () => {
    settingMode = true;
    queueMicrotask(() => { settingMode = false; });
    return false;
  });
  return () => !settingMode && !REPORTING.has(window.event?.type ?? '');
}
