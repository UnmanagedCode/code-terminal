// The way to `cct` from the page: its button, its dialog, and the dialog's commands typed unchanged
// into a real shell against the scratch cc, also behind code-hub's real login proxy and over https.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DETACH, openPty } from '../../../tests/cctTerminal.mjs';
import { paneOf, setTheme } from '../agents.mjs';
import { newShell, openProject, paneText, typeLine, until, waitRunning, waitText } from '../lib.mjs';
import { pluginFile } from '../resolve.mjs';

export const contextOptions = { permissions: ['clipboard-read', 'clipboard-write'] };

const NAME = 'Use these shells from your own terminal';
const button = (page) => page.getByRole('button', { name: NAME, exact: true });
const dialogOf = (page) => page.getByRole('dialog', { name: NAME });

async function openDialog(page) {
  await button(page).click();
  const dialog = dialogOf(page);
  await dialog.waitFor();
  return dialog;
}

async function close(page) {
  await page.keyboard.press('Escape');
  await dialogOf(page).waitFor({ state: 'hidden' });
}

const commandRow = (dialog, pattern) => dialog.locator('.command-row').filter({ has: dialog.page().locator('code', { hasText: pattern }) });

// Presses the Copy button of the command matching `pattern`; the clipboard's text after it.
async function copy(dialog, pattern) {
  const page = dialog.page();
  await page.evaluate(() => navigator.clipboard.writeText('nothing copied'));
  const row = commandRow(dialog, pattern);
  const shown = await row.locator('code').textContent();
  await row.getByRole('button').click();
  await row.getByRole('button', { name: `Copy ${shown}` }).filter({ hasText: 'Copied' }).waitFor();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  assert.equal(copied, shown, 'the clipboard holds the command shown');
  return copied;
}

// Screenshots of the page as it stands, light and dark.
async function both(page, shot, name) {
  for (const theme of ['light', 'dark']) {
    await setTheme(page, theme);
    await shot(`${name}-${theme}.png`);
  }
  await setTheme(page, 'light');
}

export async function run({ page, context, scratch, shot, issues }) {
  const temps = [];
  const terminals = [];
  const proxies = [];
  const emptyFolder = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cct-dialog-'));
    temps.push(dir);
    return dir;
  };
  const home = emptyFolder();
  // A real `sh` in `cwd`, with nothing of this process's environment that names an address.
  const shellIn = (cwd) => {
    const t = openPty(['sh'], { cwd, env: { HOME: home, PS1: '$ ' }, cols: 120, rows: 40 });
    terminals.push(t);
    let n = 0;
    // Types a command as it is and waits for it to succeed.
    t.run = async (command) => {
      t.type(`${command}\r`);
      n += 1;
      t.type(`echo status-${n}=$?\r`);
      await t.shows(`status-${n}=0`, 30_000);
    };
    return t;
  };
  const listed = async () => (await (await fetch(`${scratch.pluginBase}api/sessions`)).json()).sessions;
  const cctPort = new RegExp(`--endpoint http://127\\.0\\.0\\.1:${scratch.port}\\b`);

  try {
    // No tab: the button is at the right end, the dialog opens, and `open` names a real project.
    await page.goto(scratch.pluginBase);
    await page.getByText('No checkout open.').waitFor();
    const box = await button(page).boundingBox();
    assert.ok(box.x + box.width > 1280 - 16, `the button is at the right end: ${JSON.stringify(box)}`);
    await shot('cct-1-no-tab.png');
    let dialog = await openDialog(page);
    const projects = (await scratch.api('GET', '/api/projects')).map((p) => p.name);
    const openLine = await commandRow(dialog, /^\.\/cct open /).locator('code').textContent();
    assert.match(openLine, cctPort);
    assert.ok(projects.includes(openLine.split(' ').at(-1)), `${openLine} names a project of ${projects}`);
    await dialog.getByText('No shell is running now.').waitFor();
    await both(page, shot, 'cct-2-no-tab-usable');
    await close(page);

    // Many tabs: they scroll, and the button stays apart from the + inside the viewport.
    const names = Array.from({ length: 15 }, (_, i) => `tab-project-${i + 1}`);
    for (const name of names) await scratch.api('POST', '/api/projects', { name, noProjectConventions: true });
    for (const name of names) await openProject(page, scratch, name);
    for (const width of [1280, 240]) {
      await page.setViewportSize({ width, height: 800 });
      const overflow = await page.locator('.tabs').evaluate((el) => el.scrollWidth - el.clientWidth);
      assert.ok(overflow > 0, `the tabs overflow at ${width}px`);
      const at = await button(page).boundingBox();
      const plus = await page.getByRole('button', { name: 'Open checkout' }).boundingBox();
      assert.ok(at.x >= 0 && at.x + at.width <= width, `the button is inside ${width}px: ${JSON.stringify(at)}`);
      assert.ok(at.x - (plus.x + plus.width) >= 8, `the button stands apart from the +: ${JSON.stringify([plus, at])}`);
      await both(page, shot, `cct-3-many-tabs-${width}`);
    }
    await page.setViewportSize({ width: 1280, height: 800 });

    // Focus: opened from a focused terminal, the dialog keeps the keys from the shell.
    await openProject(page, scratch, 'alpha');
    const first = await newShell(page);
    const shell = await first.getAttribute('data-session-id');
    const pane = paneOf(page, shell);
    await typeLine(page, pane, 'echo before-$((1+1))');
    await waitText(pane, /^before-2$/m, 'the shell to answer');
    dialog = await openDialog(page);
    await page.keyboard.press('Control+1');
    await page.keyboard.type('echo leaked');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await page.getByRole('tab', { selected: true }).innerText(), 'alpha');
    assert.equal(await button(page).evaluate((el) => el === document.activeElement), true, 'focus is on the button');
    await typeLine(page, pane, 'echo after-$((1+1))');
    await waitText(pane, /^after-2$/m, 'the shell to answer after the dialog');
    assert.doesNotMatch(await paneText(pane), /leaked/);

    // Real run: the download and every command, copied with its button and typed unchanged.
    dialog = await openDialog(page);
    await commandRow(dialog, /^\.\/cct ls/).waitFor();
    await both(page, shot, 'cct-4-usable-1280');
    const wide = commandRow(dialog, /^curl /);
    const [wideCode, wideCopy] = [await wide.locator('code').boundingBox(), await wide.getByRole('button').boundingBox()];
    assert.ok(wideCopy.x >= wideCode.x + wideCode.width, `with room, Copy stands beside the command: ${JSON.stringify([wideCode, wideCopy])}`);
    await page.setViewportSize({ width: 1280, height: 1500 });
    await dialog.getByText('From another machine').click();
    await dialog.getByRole('textbox').fill('me@my-computer');
    await both(page, shot, 'cct-5-usable-whole-with-tunnel');
    await page.setViewportSize({ width: 1280, height: 800 });
    for (const width of [360, 320, 240]) {
      await page.setViewportSize({ width, height: 800 });
      const sideways = await dialog.evaluate((el) => el.scrollWidth - el.clientWidth);
      assert.equal(sideways, 0, `no sideways scroll at ${width}px`);
      await dialog.evaluate((el) => { el.scrollTop = 0; });
      await both(page, shot, `cct-6-usable-${width}`);
      await page.setViewportSize({ width, height: 2400 });
      await both(page, shot, `cct-6-usable-whole-${width}`);
    }
    await page.setViewportSize({ width: 1280, height: 800 });

    const folder = emptyFolder();
    const [download] = await Promise.all([page.waitForEvent('download'), dialog.getByRole('link', { name: 'Download cct.py' }).click()]);
    assert.equal(download.suggestedFilename(), 'cct.py');
    await download.saveAs(path.join(folder, 'cct.py'));
    const catLine = await copy(dialog, /^cat /);
    const lsLine = await copy(dialog, /^\.\/cct ls/);
    const attachLine = await copy(dialog, /^\.\/cct attach/);
    const curlLine = await copy(dialog, /^curl /);
    const openCommand = await copy(dialog, /^\.\/cct open/);
    for (const line of [lsLine, attachLine, openCommand]) assert.match(line, cctPort, 'the command names the scratch cc');
    assert.ok(attachLine.endsWith(` ${shell}`), attachLine);
    await close(page);

    const t = shellIn(folder);
    await t.run(catLine);
    await t.run(lsLine);
    assert.ok(t.raw.includes(shell), 'ls lists the shell');
    t.type(`${attachLine}\r`);
    await pane.getByRole('button', { name: 'Reattach here' }).waitFor();
    t.type('echo cct-$((40+2))\r');
    await t.shows('cct-42\r\n');
    t.type(DETACH);
    await t.shows(`[detached from ${shell}]`);
    assert.equal((await listed()).find((s) => s.id === shell).state.kind, 'running');
    await pane.getByRole('button', { name: 'Reattach here' }).click();
    await waitRunning(pane);

    const second = shellIn(emptyFolder());
    await second.run(curlLine);
    const before = (await listed()).length;
    second.type(`${openCommand}\r`);
    await until(async () => (await listed()).length === before + 1, 'cct open to open a shell');
    second.type('echo opened-$((40+2))\r');
    await second.shows('opened-42\r\n');
    second.type(DETACH);
    await second.shows('[detached from ');

    // Without navigator.clipboard, as on a plain-http page off loopback, Copy still copies.
    const bare = await context.newPage();
    await bare.addInitScript(() => { Object.defineProperty(navigator, 'clipboard', { value: undefined }); });
    await bare.goto(scratch.pluginBase);
    assert.equal(await bare.evaluate(() => navigator.clipboard), undefined);
    const bareDialog = await openDialog(bare);
    const row = commandRow(bareDialog, /^curl /);
    const wanted = await row.locator('code').textContent();
    await page.evaluate(() => navigator.clipboard.writeText('nothing copied'));
    await row.getByRole('button').click();
    await row.getByRole('button').filter({ hasText: 'Copied' }).waitFor();
    await bareDialog.getByText('From another machine').click();
    await bareDialog.getByRole('textbox').press('Control+v');
    assert.equal(await bareDialog.getByRole('textbox').inputValue(), wanted, 'what was pasted is the command');
    issues.csp.push(...await bare.evaluate(() => window.__cspViolations));
    await bare.close();

    // An answer that tells nothing: no command, and Check again asks once more.
    const errorsBefore = issues.errors.length;
    await page.route('**/cct.py', (route) => route.fulfill({ status: 503, body: 'no' }));
    dialog = await openDialog(page);
    await dialog.getByText('Could not check whether cct can use').waitFor();
    assert.equal(await dialog.getByRole('button', { name: /^Copy / }).count(), 0);
    await both(page, shot, 'cct-7-unsure');
    await page.unroute('**/cct.py');
    await dialog.getByRole('button', { name: 'Check again' }).click();
    await commandRow(dialog, /^\.\/cct ls/).waitFor();
    await close(page);

    // code-hub's real login gate.
    const { startAuthProxy } = await import(pluginFile('code-hub', 'src', 'authproxy.js'));
    const { generateSelfSigned } = await import(pluginFile('code-hub', 'src', 'selfsigned.js'));
    const proxy = await startAuthProxy(() => scratch.port, { host: '127.0.0.1' });
    proxies.push(proxy);
    const shared = await context.newPage();
    await shared.goto(`http://127.0.0.1:${proxy.port}/plugins/code-terminal/?__hubauth=${proxy.token}`);
    let sharedDialog = await openDialog(shared);
    await sharedDialog.getByText('asks for a login, and cct can\'t log in.').waitFor();
    assert.equal(await sharedDialog.getByRole('button', { name: /^Copy / }).count(), 0);
    assert.equal(await sharedDialog.getByRole('link', { name: 'Download cct.py' }).count(), 0);
    await both(shared, (file) => shared.screenshot({ path: new URL(`../out/${file}`, import.meta.url).pathname }), 'cct-8-login');
    await close(shared);
    proxy.setAuth(false);
    sharedDialog = await openDialog(shared);
    const throughProxy = await copy(sharedDialog, /^\.\/cct ls/);
    assert.ok(throughProxy.includes(`:${proxy.port}`), throughProxy);
    const third = shellIn(folder);
    await third.run(throughProxy);
    assert.ok(third.raw.includes(shell), 'ls through the proxy lists the shell');
    issues.csp.push(...await shared.evaluate(() => window.__cspViolations));
    await shared.close();

    const tls = await startAuthProxy(() => scratch.port, { host: '127.0.0.1', tls: generateSelfSigned({ ipAddresses: ['127.0.0.1'] }) });
    proxies.push(tls);
    const secure = await context.browser().newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 800 } });
    try {
      const https = await secure.newPage();
      await https.goto(`https://127.0.0.1:${tls.port}/plugins/code-terminal/?__hubauth=${tls.token}`);
      const httpsDialog = await openDialog(https);
      await httpsDialog.getByText('It works with http addresses only').waitFor();
      assert.equal(await httpsDialog.getByRole('button', { name: /^Copy / }).count(), 0);
      await both(https, (file) => https.screenshot({ path: new URL(`../out/${file}`, import.meta.url).pathname }), 'cct-9-https');
    } finally { await secure.close(); }

    // What this part provokes: the refused and the failed check. Everything else stays an error.
    const expected = /^Failed to load resource: the server responded with a status of (401|503) /;
    issues.errors.splice(errorsBefore, Infinity, ...issues.errors.slice(errorsBefore).filter((e) => !expected.test(e)));
  } finally {
    for (const t of terminals) t.close();
    for (const p of proxies) p.close();
    for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
  }
}
