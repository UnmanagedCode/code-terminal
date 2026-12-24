// "Open terminal" in code-conductor's own project and worktree ⋮ menus: a click opens (or reuses) that
// checkout's tab in the plugin frame without reloading it, and an untrusted param shows only as text.
import assert from 'node:assert/strict';
import path from 'node:path';
import { createWorktree } from '../../scratch-cc.mjs';
import { activeTab, cwdName, panes, until, waitRunning } from '../lib.mjs';

export async function run({ page, scratch, shot }) {
  await scratch.api('POST', '/api/projects', { name: 'menu-demo', noProjectConventions: true });
  const wt = await createWorktree(scratch, 'menu-demo', 'feat');
  const label = `menu-demo/${wt.name}`;
  await page.goto(scratch.url);
  await page.getByRole('tab', { name: 'Projects' }).click();

  // Opens `Open terminal` from the ⋮ of a sidebar row (`selector` finds the row) and returns the plugin frame.
  async function openTerminal(row, trigger) {
    // The last-used trigger keeps focus, and with it a tooltip that covers the rows below it.
    await page.evaluate(() => document.activeElement?.blur());
    await page.mouse.move(0, 0);
    await page.getByRole('tooltip').waitFor({ state: 'hidden' });
    await row.hover();
    await row.getByRole('button', { name: trigger, exact: true }).click();
    await page.getByRole('menuitem', { name: /^Open terminal/ }).click();
    // cc animates the menu out; the next one must not open beside it.
    await page.getByRole('menu').waitFor({ state: 'detached' });
    return page.frameLocator('iframe[data-plugin-frame]');
  }
  const projectRow = page.locator('[data-project-row="menu-demo"]');
  const worktreeRow = () => page.locator(`[data-worktree-row="${wt.name}"]`);
  await projectRow.waitFor();
  await worktreeRow().waitFor();

  // Worktree row: the worktree's tab, one shell, running in the worktree.
  const frame = await openTerminal(worktreeRow(), 'Worktree menu');
  await until(async () => (await activeTab(frame).innerText().catch(() => '')) === label, `the ${label} tab to be active`);
  await waitRunning(panes(frame).first());
  assert.equal(await cwdName(page, panes(frame).first()), path.basename(wt.path));
  await shot('menu-1-worktree.png');

  // Project row: the same frame retargets in place (no reload) to the main checkout.
  await frame.locator('body').evaluate(() => { window.__menuMark = 1; });
  await openTerminal(projectRow, 'Project menu');
  await until(async () => (await activeTab(frame).innerText().catch(() => '')) === 'menu-demo', 'the menu-demo tab to be active');
  await waitRunning(panes(frame).first());
  assert.equal(await frame.locator('body').evaluate(() => window.__menuMark), 1, 'the plugin frame was reloaded');
  assert.deepEqual(await frame.getByRole('tab').allInnerTexts(), [label, 'menu-demo']);
  assert.equal(await cwdName(page, panes(frame).first()), 'menu-demo');
  await shot('menu-2-project-retarget.png');

  // Worktree again: its tab is reused, with no extra shell.
  const shells = await panes(frame).count();
  await openTerminal(worktreeRow(), 'Worktree menu');
  await until(async () => (await activeTab(frame).innerText().catch(() => '')) === label, 'the worktree tab to be reused');
  await waitRunning(panes(frame).first());
  assert.equal((await frame.getByRole('tab').allInnerTexts()).length, 2);
  assert.equal(await panes(frame).count(), shells);

  // While the page's fresh listing is held: an open tab switches at once, a not-open checkout shows
  // "Opening…" with no pane (so typing reaches no shell), and picking a tab cancels the request.
  let release;
  const held = new Promise((r) => { release = r; });
  await page.route('**/plugins/code-terminal/api/projects', async (route) => { await held; await route.continue(); });
  await openTerminal(projectRow, 'Project menu');
  await until(async () => (await activeTab(frame).innerText().catch(() => '')) === 'menu-demo', 'the open tab to switch before the listing');
  await shot('menu-3-instant.png');

  const wt2 = await createWorktree(scratch, 'menu-demo', 'feat2');
  const label2 = `menu-demo/${wt2.name}`;
  const worktreeRow2 = page.locator(`[data-worktree-row="${wt2.name}"]`);
  await worktreeRow2.waitFor();
  await openTerminal(worktreeRow2, 'Worktree menu');
  await frame.getByRole('status').filter({ hasText: `Opening ${label2}…` }).waitFor();
  assert.equal(await panes(frame).count(), 0);
  await shot('menu-4-pending.png');

  await frame.getByRole('tab', { name: label, exact: true }).click();
  await waitRunning(panes(frame).first());
  assert.equal(await frame.getByRole('status').count(), 0);
  await shot('menu-5-cancelled.png');
  const listed = page.waitForResponse((r) => r.url().includes('/plugins/code-terminal/api/projects'));
  release();
  await listed;
  await page.unroute('**/plugins/code-terminal/api/projects');
  await frame.getByRole('tab').first().waitFor();
  assert.deepEqual(await frame.getByRole('tab').allInnerTexts(), [label, 'menu-demo']);
  assert.equal(await frame.getByRole('alert').count(), 0);

  // Not held: the new worktree opens with one running shell.
  await openTerminal(worktreeRow2, 'Worktree menu');
  await until(async () => (await activeTab(frame).innerText().catch(() => '')) === label2, `the ${label2} tab to be active`);
  await waitRunning(panes(frame).first());
  assert.equal(await panes(frame).count(), 1);
  await shot('menu-6-opened.png');

  // An unknown, markup-bearing name is text in an alert; the stored tabs stay.
  await page.goto(`${scratch.pluginBase}?ccProject=${encodeURIComponent('<b>nope</b>')}`);
  const alert = page.getByRole('alert');
  await alert.waitFor();
  assert.ok((await alert.innerText()).includes('<b>nope</b>'));
  assert.equal(await page.locator('.alert b').count(), 0);
  assert.deepEqual(await page.getByRole('tab').allInnerTexts(), [label, 'menu-demo', label2]);
  await shot('menu-7-invalid.png');
}
