// Output in two panes survives a browser reload: both reattach, the latest
// output is visible, and scrolling up shows the earliest lines. After a restart of
// the plugin, a stored layout that names its shells by UUID still shows both panes,
// ended, and Restart opens a shell in one.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PLUGIN_ID } from '../../scratch-cc.mjs';
import { activeTab, newShell, openProject, panes, splitPane, typeLine, until, waitRunning, waitText, paneText } from '../lib.mjs';

export async function run({ page, scratch, shot, issues }) {
  await scratch.api('POST', '/api/projects', { name: 'reload-demo', noProjectConventions: true });
  await openProject(page, scratch, 'reload-demo');
  const a = await newShell(page);
  const b = await splitPane(page, a, 'Split side by side');
  const nonce = `NONCE${Date.now()}`;
  for (const [i, pane] of [a, b].entries()) {
    await typeLine(page, pane, `seq 1 2000; echo ${nonce}-${i}-done`);
    await waitText(pane, new RegExp(`^${nonce}-${i}-done`, 'm'), `nonce in pane ${i}`);
  }
  await shot('reload-1-before.png');

  await page.reload();
  await until(async () => (await panes(page).count()) === 2, 'both panes after reload');
  for (let i = 0; i < 2; i++) {
    const pane = panes(page).nth(i);
    await waitRunning(pane);
    await waitText(pane, new RegExp(`^${nonce}-${i}-done`, 'm'), `nonce in pane ${i} after reload`);
  }
  assert.equal(await activeTab(page).innerText(), 'reload-demo');
  await shot('reload-2-after.png');

  // Scroll the first pane to the top of its scrollback.
  const first = panes(page).nth(0);
  await first.locator('.pane-terminal').hover();
  await until(async () => {
    for (let k = 0; k < 25; k++) await page.mouse.wheel(0, -5000);
    return /^1\n2\n3\n/m.test(await paneText(first));
  }, 'the earliest lines in scrollback', 60000);
  assert.match(await paneText(first), /^1\n2\n3\n/m);
  await shot('reload-3-scrolled-top.png');

  // The page is away, so it saves nothing over the file.
  await page.goto('about:blank');
  const file = path.join(scratch.dataDir, 'layouts', 'reload-demo', 'main.json');
  const uuids = fs.readFileSync(file, 'utf8').replace(/"sessionId":"([0-9a-f]{8})"/g, '"sessionId":"$1-3c1a-4c1e-9d2a-1f2e3d4c5b6a"');
  assert.equal(uuids.match(/-3c1a-/g)?.length, 2);
  fs.writeFileSync(file, uuids);
  await scratch.api('POST', `/api/plugins/${PLUGIN_ID}/restart`);
  const gone = [...uuids.matchAll(/"sessionId":"([0-9a-f]{8})/g)].map((m) => m[1]);
  const missing = [];
  page.on('response', (r) => { if (r.status() === 404) missing.push(r.url()); });
  await openProject(page, scratch, 'reload-demo');
  await until(async () => (await panes(page).count()) === 2, 'both panes after the restart');
  const restart = (i) => panes(page).nth(i).getByRole('button', { name: 'Restart' });
  for (let i = 0; i < 2; i++) await restart(i).waitFor();
  await shot('reload-4-shells-gone.png');
  await restart(0).click();
  await waitRunning(panes(page).nth(0));
  await restart(1).waitFor();
  await shot('reload-5-restarted.png');
  // The browser reports each 404 for a shell that is gone, and only those.
  assert.ok(missing.every((url) => gone.some((id) => url.includes(`/api/sessions/${id}`))), missing.join());
  issues.errors = issues.errors.filter((e) => !(gone.some((id) => e.includes(`/api/sessions/${id}/io?`)) || /^Failed to load resource.*404/.test(e)));
}
