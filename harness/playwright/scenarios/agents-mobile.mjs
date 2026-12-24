// Shared shells on a phone, by tap only: the switch and its menu, the notice, the tab's count,
// a shell shown below the others, the blocked hint, and typing that goes on after a choice.
import assert from 'node:assert/strict';
import { accessSwitch, assertVariant, choose, headerFacts, notice, paneOf, setTheme, startAgent } from '../agents.mjs';
import { newShell, openProject, panes, until, waitRunning, waitText, waitUnwrapped } from '../lib.mjs';

const PHONE = { width: 360, height: 740 };
export const contextOptions = { viewport: PHONE, hasTouch: true, isMobile: true };

const tap = (l) => l.tap();
const inside = (box, view, what) => assert.ok(
  box.x >= 0 && box.y >= 0 && box.x + box.width <= view.width + 0.5 && box.y + box.height <= view.height + 0.5, `${what} leaves the screen: ${JSON.stringify(box)}`);

export async function run({ page, scratch, shot }) {
  await scratch.api('POST', '/api/projects', { name: 'phone-demo', noProjectConventions: true });
  const agent = await startAgent(scratch, 'phone-demo');
  const both = async (name) => {
    for (const theme of ['light', 'dark']) {
      await setTheme(page, theme);
      await shot(`agents-mobile-${name}-${theme}.png`);
    }
    await setTheme(page, 'light');
  };
  const focusClass = () => page.evaluate(() => document.activeElement?.className);
  // No header on the page overflows, and each shows what its width allows.
  const headers = async (what, held = null) => {
    for (const pane of await panes(page).all()) {
      const isAgent = (await pane.getAttribute('aria-label')).startsWith('Agent shell');
      const isHeld = held !== null && (await pane.getAttribute('data-session-id')) === held;
      assertVariant(await headerFacts(pane), `${what}, ${isAgent ? 'agent' : 'user'}`, { agent: isAgent, held: isHeld });
    }
  };

  await openProject(page, scratch, 'phone-demo');
  // Another scenario's agent shells would be announced here first.
  await page.evaluate(async () => {
    const { sessions } = await (await fetch('api/sessions')).json();
    for (const s of sessions.filter((r) => r.openedBy === 'agent')) await fetch(`api/sessions/${s.id}`, { method: 'DELETE', headers: { 'content-type': 'application/json' } });
  });
  const mine = await newShell(page);
  await headers('one pane');
  assert.equal((await headerFacts(mine)).short.text, 'Private');
  await both('1-calm');

  // The menu lies inside the screen with rows a finger can hit, and follows its switch when the page resizes, as it does under the soft keyboard.
  await tap(mine.locator('.xterm-screen'));
  assert.equal(await focusClass(), 'xterm-touch-input');
  await tap(accessSwitch(mine));
  const menu = page.getByRole('menu', { name: 'Agent access' });
  await menu.waitFor();
  inside(await menu.boundingBox(), PHONE, 'the menu');
  for (const row of await page.getByRole('menuitemradio').all()) assert.ok((await row.boundingBox()).height >= 44, 'a menu row is under 44px');
  await both('2-menu');
  for (const height of [420, PHONE.height]) {
    await page.setViewportSize({ width: PHONE.width, height });
    await until(async () => (await page.evaluate(() => innerHeight)) === height, 'the resize');
    assert.equal(await menu.count(), 1, 'the menu stays open');
    const [m, s] = [await menu.boundingBox(), await accessSwitch(mine).boundingBox()];
    inside(m, { width: PHONE.width, height }, 'the menu after a resize');
    assert.ok(Math.abs(m.y - (s.y + s.height)) < 2, 'the menu is under its switch');
  }
  await tap(page.getByRole('menuitemradio', { name: 'Agents can type' }));
  await until(async () => (await accessSwitch(mine).getAttribute('aria-label')) === 'Agent access: Agents can type', 'the chosen level');
  // The touch input has focus again, and what is typed arrives exactly once.
  assert.equal(await focusClass(), 'xterm-touch-input', 'focus is back on the touch input');
  await page.keyboard.insertText('echo once-$((20+3))');
  await page.keyboard.press('Enter');
  await waitText(mine, /^once-23$/m, 'the command typed after the choice');
  await waitUnwrapped(mine, /\$ echo once-\$\(\(20\+3\)\)\s*once-23/, 'the command, once');

  // Notice and count; the tab keeps its label, count and × in reach. Show stacks.
  const server = await agent.open('dev server');
  await notice(page).waitFor();
  const count = page.getByRole('button', { name: 'Actions for phone-demo, 1 agent shell not shown' });
  await count.waitFor();
  for (const [what, l] of [['the label', page.getByRole('tab', { name: 'phone-demo' })], ['the count', count], ['×', page.getByRole('button', { name: 'Close phone-demo' })]]) {
    inside(await l.boundingBox(), PHONE, what);
    await l.tap({ trial: true });
  }
  const lines = await notice(page).locator('span:not(.agent-mark)').evaluate((el) => Math.round(el.getBoundingClientRect().height / Number.parseFloat(getComputedStyle(el).fontSize)));
  assert.ok(lines <= 3, `the notice's text is ${lines}em high: more than two lines`);
  await both('3-notice');
  await tap(notice(page).getByRole('button', { name: 'Show' }));
  const theirs = paneOf(page, server);
  await waitRunning(theirs);
  const [top, below] = [await mine.boundingBox(), await theirs.boundingBox()];
  assert.ok(below.y >= top.y + top.height && Math.abs(below.width - top.width) < 1, 'the shown pane is stacked at full width');
  await headers('stacked');
  assert.equal((await headerFacts(theirs)).short.text, 'Type');
  await both('4-stacked');

  // The hint's two lines beside the agent mark.
  await tap(theirs.locator('.xterm-screen'));
  await page.keyboard.insertText('echo half');
  await theirs.locator('.pane-hint').waitFor({ timeout: 8000 });
  await headers('held, stacked', server);
  await both('5-hint');

  // Side by side there is room for the mark and the paused switch only; its menu has the text.
  await tap(theirs.getByRole('button', { name: 'Split side by side' }));
  await until(async () => (await panes(page).count()) === 3, 'a side-by-side pane');
  await waitRunning(panes(page).nth(2));
  // The split attached the pane again, and the line is still open.
  await theirs.locator('.access-badge').waitFor({ timeout: 8000 });
  await headers('held, side by side', server);
  await both('6-side-by-side');
  await tap(accessSwitch(theirs));
  await menu.getByText("Agents can't type yet: press Enter or Ctrl+C").waitFor();
  inside(await menu.boundingBox(), PHONE, 'the menu of a narrow pane');
  await both('7-held-menu');
  await page.keyboard.press('Escape');

  // The narrowest phone.
  await page.setViewportSize({ width: 320, height: 640 });
  await until(async () => (await page.evaluate(() => innerWidth)) === 320, 'the resize');
  await headers('held, 320px', server);
  await both('8-320px');
  await page.setViewportSize(PHONE);
  await choose(page, theirs, 'Private', tap);
  await until(async () => (await theirs.locator('.access-badge').count()) === 0, 'no hint at private');
}
