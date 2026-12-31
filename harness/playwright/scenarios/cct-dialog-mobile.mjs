// The way to `cct` on a phone-sized touch page: the button stays in reach beside many tabs, the
// dialog fits, its long commands wrap, every Copy button can be tapped, and no keyboard comes up.
import assert from 'node:assert/strict';
import { setTheme } from '../agents.mjs';
import { newShell, openProject } from '../lib.mjs';

export const contextOptions = { viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true, permissions: ['clipboard-read', 'clipboard-write'] };

const NAME = 'Use these shells from your own terminal';
const textFocused = (page) => page.evaluate(() => ['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName));

export async function run({ page, scratch, shot }) {
  const names = Array.from({ length: 6 }, (_, i) => `phone-project-${i + 1}`);
  for (const name of names) await scratch.api('POST', '/api/projects', { name, noProjectConventions: true });
  for (const name of names) await openProject(page, scratch, name);
  const pane = await newShell(page);
  await pane.locator('.xterm-screen').tap();
  assert.equal(await textFocused(page), true, 'the terminal takes the typing before the dialog');

  const button = page.getByRole('button', { name: NAME, exact: true });
  const at = await button.boundingBox();
  assert.ok(at.x >= 0 && at.x + at.width <= 360, `the button is inside the viewport: ${JSON.stringify(at)}`);
  await shot('cct-m1-tabs.png');

  await button.tap();
  const dialog = page.getByRole('dialog', { name: NAME });
  await dialog.locator('.command-row').first().waitFor();
  assert.equal(await textFocused(page), false, 'opening focuses no text input');
  const box = await dialog.boundingBox();
  assert.ok(box.x >= 0 && box.x + box.width <= 360 && box.y >= 0 && box.y + box.height <= 740, `the dialog is inside the viewport: ${JSON.stringify(box)}`);
  assert.equal(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth), 0, 'no sideways scroll');
  const curl = await dialog.locator('.command-row code').first().evaluate((el) => ({ height: el.getBoundingClientRect().height, line: parseFloat(getComputedStyle(el).lineHeight) || parseFloat(getComputedStyle(el).fontSize) * 1.2 }));
  assert.ok(curl.height > curl.line * 1.8, `the curl line wraps: ${JSON.stringify(curl)}`);
  for (const theme of ['light', 'dark']) {
    await setTheme(page, theme);
    await shot(`cct-m2-top-${theme}.png`);
  }
  await setTheme(page, 'light');

  await dialog.getByText('From another machine').tap();
  await dialog.getByRole('textbox').fill('me@my-computer');
  await dialog.getByRole('textbox').blur();
  const copies = dialog.getByRole('button', { name: /^Copy / });
  const count = await copies.count();
  assert.equal(count, 7, 'every command has its button');
  // Where everything in the dialog stands.
  const places = () => dialog.evaluate((el) => [el, ...el.querySelectorAll('*:not(.sr-only)')].map((node) => {
    const { x, y, width, height } = node.getBoundingClientRect();
    return { node: `${node.tagName} ${node.textContent.slice(0, 30)}`.replace('Copied', 'Copy'), x, y, width, height };
  }));
  for (const width of [360, 320, 240]) {
    await page.setViewportSize({ width, height: 740 });
    for (let i = 0; i < count; i++) {
      const row = dialog.locator('.command-row').nth(i);
      const [code, copy] = [await row.locator('code').boundingBox(), await copies.nth(i).boundingBox()];
      assert.ok(copy.y >= code.y + code.height, `Copy is below the command at ${width}px: ${JSON.stringify([code, copy])}`);
      await copies.nth(i).filter({ hasText: /^Copy$/ }).waitFor();
      await copies.nth(i).scrollIntoViewIfNeeded();
      const before = await places();
      await copies.nth(i).tap();
      await copies.nth(i).filter({ hasText: 'Copied' }).waitFor();
      assert.deepEqual(await places(), before, `pressing Copy moves nothing at ${width}px`);
    }
    assert.equal(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth), 0, `no sideways scroll with the tunnel shown at ${width}px`);
    for (const theme of ['light', 'dark']) {
      await setTheme(page, theme);
      await shot(`cct-m3-bottom-${width}-${theme}.png`);
    }
    await setTheme(page, 'light');
  }
  await page.setViewportSize({ width: 360, height: 740 });

  await dialog.getByRole('button', { name: 'Close', exact: true }).tap();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await textFocused(page), false, 'closing focuses no text input');
}
