// Real xterm under happy-dom, which has no `window.event`: the tests set it as a browser does.
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { Terminal } from '@xterm/xterm';
import { watchKeyPresses } from './keyPresses';

let t: Terminal;
// [bytes, whether they counted as the user's]
let sent: [string, boolean][];
const during = (type: string | undefined, act: () => void) => {
  vi.stubGlobal('event', type && new Event(type));
  try { act(); } finally { vi.unstubAllGlobals(); }
};
const write = (data: string) => new Promise<void>((r) => t.write(data, r));

beforeEach(() => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  t = new Terminal();
  const pressed = watchKeyPresses(t);
  sent = [];
  t.onData((d) => sent.push([d, pressed()]));
  t.open(host);
});
afterEach(() => {
  t.dispose();
  document.body.innerHTML = '';
});

const REPORTS = ['\x1b[I', '\x1b[<0;10;5M'];

// Invariant: what the user enters counts whatever its bytes are, also with no event at all (IME, a pasted clipboard).
test.each(['keydown', 'keypress', 'input', 'compositionend', 'paste', 'click', undefined])('what is entered during %s counts, also with the bytes of a report', (type) => {
  during(type, () => {
    for (const d of ['a', ...REPORTS]) t.input(d);
    t.paste(REPORTS[0]);
  });
  expect(sent).toEqual(['a', ...REPORTS, REPORTS[0]].map((d) => [d, true]));
});

// Invariant: what is sent while the browser handles the mouse or focus does not count, whatever its bytes are.
test.each(['mousedown', 'mouseup', 'mousemove', 'wheel', 'focus', 'blur'])('what is sent during %s does not count', (type) => {
  during(type, () => { for (const d of ['a', ...REPORTS]) t.input(d); });
  expect(sent).toEqual(['a', ...REPORTS].map((d) => [d, false]));
});

// Invariant: the report xterm sends when a program turns focus reports on does not count, and a key right after it does.
test('the report that answers CSI ? 1004 h does not count, and the next key does', async () => {
  await write('\x1b[?1004h');
  expect(sent).toEqual([[expect.stringMatching(/^\x1b\[[IO]$/), false]]);
  t.input('a');
  expect(sent.at(-1)).toEqual(['a', true]);
});
