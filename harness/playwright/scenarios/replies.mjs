// A program in the real page asks where the cursor is and what the background
// colour is, and reads exactly one reply to each: the backend's, with the page's colour.
import assert from 'node:assert/strict';
import { newShell, openProject, typeLine, waitUnwrapped } from '../lib.mjs';

export async function run({ page, scratch, shot }) {
  await scratch.api('POST', '/api/projects', { name: 'replies-demo', noProjectConventions: true });
  await openProject(page, scratch, 'replies-demo');
  const pane = await newShell(page);
  // The queries go out once `read` has the terminal; it collects everything sent back in two seconds.
  await typeLine(page, pane, String.raw`clear; (sleep 0.5; printf '\033[6n\033]11;?\033\\') & IFS= read -rsd '' -t 2 r; printf 'GOT<%q>\n' "$r"`);
  const [, got] = await waitUnwrapped(pane, /GOT<(\$'.*?')>/, 'the replies');
  await shot('replies-1-got.png');
  const background = await page.evaluate(() => {
    const ctx = document.createElement('canvas').getContext('2d');
    ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--background').trim();
    ctx.fillRect(0, 0, 1, 1);
    return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3).map((v) => v.toString(16).padStart(2, '0').repeat(2)).join('/');
  });
  assert.match(got, /^\$'\\E\[\d+;\d+R\\E\]11;rgb:[\da-f/]+\\E\\\\'$/, `replies: ${got}`);
  assert.ok(got.includes(`rgb:${background}`), `${got} is not the page's background ${background}`);
}
