// Who observes a shell, on a desktop: the button and its menu at each header
// width, the pause banner, and stopping from both.
import { observe, observerButton, splitAndCheck, sweepHeld } from '../observers.mjs';

export async function run({ page, scratch, shot }) {
  const { agents, pane, start, headers, both } = await observe({ page, scratch, shot, project: 'observed-demo', prefix: 'observers' });
  await start();
  await observerButton(pane).waitFor();
  // Narrower and narrower: the label, then a number, then a small number on the bell.
  await page.setViewportSize({ width: 660, height: 700 });
  await headers('medium', 1);
  await both('6-medium');
  await page.setViewportSize({ width: 1280, height: 800 });
  await splitAndCheck(page, pane, 'Split side by side', (l) => l.click());
  await splitAndCheck(page, pane, 'Split side by side', (l) => l.click());
  await headers('narrow', 1);
  await both('7-narrow');
  await page.setViewportSize({ width: 480, height: 700 });
  await headers('narrowest', 1);
  await both('8-narrowest');
  await page.setViewportSize({ width: 1280, height: 800 });
  await sweepHeld({ page, scratch, shot, agents, prefix: 'observers' });
}
