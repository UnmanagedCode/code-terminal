// The same on a phone, by tap only.
import assert from 'node:assert/strict';
import { observe, observerButton, splitAndCheck, sweepHeld } from '../observers.mjs';

const PHONE = { width: 360, height: 740 };
export const contextOptions = { viewport: PHONE, hasTouch: true, isMobile: true };

export async function run({ page, scratch, shot }) {
  const tap = (l) => l.tap();
  // The menu lies inside the screen, with rows a finger can hit.
  const check = async (menu) => {
    const box = await menu.boundingBox();
    assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= PHONE.width + 0.5 && box.y + box.height <= PHONE.height + 0.5, JSON.stringify(box));
    for (const row of await menu.getByRole('menuitem').all()) assert.ok((await row.boundingBox()).height >= 44, 'a menu row is under 44px');
  };
  const { agents, pane, start, headers, both } = await observe({ page, scratch, shot, project: 'observed-phone', prefix: 'observers-mobile', press: tap, check });
  await start();
  await observerButton(pane).waitFor();
  assert.ok((await observerButton(pane).boundingBox()).width >= 44, 'the button is under 44px wide');
  await splitAndCheck(page, pane, 'Split side by side', tap);
  await headers('side by side', 1);
  await both('6-side-by-side');
  await page.setViewportSize({ width: 320, height: 640 });
  await headers('320px', 1);
  await both('7-320px');
  await page.setViewportSize(PHONE);
  await sweepHeld({ page, scratch, shot, agents, press: tap, prefix: 'observers-mobile' });
}
