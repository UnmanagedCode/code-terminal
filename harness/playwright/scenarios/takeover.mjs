// A shell changes hands only when the user asks: against the real `cct`, a pane that mounts or
// reconnects shows Reattach here; a reload and a return to cc's view get the shell back; a
// duplicated browser tab takes it, and one click then tells the two apart.
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { DETACH, openCct } from '../../../tests/cctTerminal.mjs';
import { paneOf } from '../agents.mjs';
import { newShell, openProject, typeLine, until, waitRunning, waitText } from '../lib.mjs';

// Longer than RETRY_MAX_MS (frontend/src/terminal/socket.ts).
const PAST_RETRIES_MS = 6000;

export async function run({ page, scratch, shot }) {
  await scratch.api('POST', '/api/projects', { name: 'takeover-demo', noProjectConventions: true });
  await openProject(page, scratch, 'takeover-demo');
  const first = await newShell(page);
  const shell = await first.getAttribute('data-session-id');
  const pane = paneOf(page, shell);
  const reattach = (p) => paneOf(p, shell).getByRole('button', { name: 'Reattach here' });
  const stateOf = (p) => paneOf(p, shell).getAttribute('data-state');
  const clients = [];
  const cctAttach = () => {
    const t = openCct(['attach', '--endpoint', scratch.url, shell]);
    clients.push(t);
    return t;
  };
  let sum = 0;
  // `cct` still has the shell: it shows what the shell prints now.
  const goesOn = async (t) => {
    sum += 1;
    t.type(`echo cct-$((${sum}+1000))\r`);
    await t.shows(`cct-${sum + 1000}\r\n`);
  };

  try {
    // Mount trigger: a reload mounts the pane while `cct` has the shell.
    await typeLine(page, pane, 'echo page-$((1+1))');
    await waitText(pane, /^page-2$/m, 'the page to have the shell');
    const t = cctAttach();
    await reattach(page).waitFor();
    await shot('takeover-1-taken-by-cct.png');
    await page.reload();
    await reattach(page).waitFor();
    await goesOn(t);
    assert.equal(await stateOf(page), 'detached');
    await shot('takeover-2-reload-refused.png');

    // Takeover: the button.
    await reattach(page).click();
    await waitRunning(pane);
    assert.deepEqual(await t.ended(), { code: 0, sameSettings: true });
    await shot('takeover-3-reattached.png');

    // The page's sockets are passed through, their hellos noted; `hold` delays the next one.
    let socket = null;
    let hello = null;
    let hold = null;
    let held = false;
    await page.routeWebSocket(/\/io\?/, async (ws) => {
      if (hold) {
        const released = hold;
        hold = null;
        held = true;
        await released;
      }
      const server = ws.connectToServer();
      server.onMessage((m) => {
        if (typeof m === 'string' && JSON.parse(m).type === 'hello') hello = JSON.parse(m);
        ws.send(m);
      });
      socket = { ws, server };
    });
    await page.reload();
    await waitRunning(pane);

    // Reconnect trigger: the socket drops, and `cct` attaches before the page is back.
    let release;
    hold = new Promise((r) => { release = r; });
    await socket.ws.close({ code: 4999, reason: 'dropped by the test' });
    await socket.server.close();
    await until(() => held, 'the page to reconnect');
    const u = cctAttach();
    await u.shows('cct-1001');
    release();
    await reattach(page).waitFor();
    await goesOn(u);
    assert.equal(await stateOf(page), 'detached');
    await shot('takeover-4-reconnect-refused.png');
    u.type(DETACH);
    assert.equal((await u.ended()).code, 0);
    hello = null;
    await reattach(page).click();
    await waitRunning(pane);

    // Reload while the backend still holds the old connection: a second socket under the page's own ID stands for it.
    const { connection } = await until(() => hello, 'the hello of the page');
    const old = new WebSocket(`${scratch.pluginBase.replace(/^http/, 'ws')}api/sessions/${shell}/io?cols=80&rows=24&connection=${connection}`, { origin: scratch.url });
    const heard = { connection: null, closed: null };
    old.on('message', (data, isBinary) => {
      const m = isBinary ? null : JSON.parse(data);
      if (m?.type === 'hello') heard.connection = m.connection;
    });
    old.on('close', (code) => { heard.closed = code; });
    try {
      await until(() => heard.connection, 'the second socket to be let in');
      assert.equal(heard.connection, connection);
      await reattach(page).waitFor();
      assert.equal(heard.closed, null);
      await page.reload();
      await waitRunning(pane);
      assert.equal(await reattach(page).count(), 0);
      await until(() => heard.closed === 4000, 'the old connection to be replaced');
      await shot('takeover-5-reload-own-id.png');
    } finally { old.terminate(); }

    // A duplicated tab copies sessionStorage, as `window.open` without `noopener` does.
    const [copy] = await Promise.all([page.waitForEvent('popup'), page.evaluate(() => { window.open(location.href); })]);
    await waitRunning(paneOf(copy, shell));
    await reattach(page).waitFor();
    await page.waitForTimeout(PAST_RETRIES_MS);
    assert.deepEqual([await stateOf(page), await stateOf(copy)], ['detached', 'running']);
    await shot('takeover-6-duplicated-original.png');
    await copy.screenshot({ path: new URL('../out/takeover-7-duplicate.png', import.meta.url).pathname });
    await reattach(page).click();
    await waitRunning(pane);
    await reattach(copy).waitFor();
    await copy.reload();
    await reattach(copy).waitFor();
    assert.deepEqual([await stateOf(page), await stateOf(copy)], ['running', 'detached']);
    await copy.screenshot({ path: new URL('../out/takeover-8-duplicate-refused.png', import.meta.url).pathname });
    await copy.close();

    // cc's view: another full view removes the plugin's frame, returning mounts a new one.
    const view = '#plugin/code-terminal/?project=takeover-demo';
    await page.goto(`${scratch.url}/${view}`);
    const cc = page.frameLocator('iframe[data-plugin-frame]');
    await waitRunning(paneOf(cc, shell));
    await page.evaluate(() => { location.hash = '#costs'; });
    await until(async () => (await page.locator('iframe[data-plugin-frame]').count()) === 0, 'the plugin frame to be removed');
    await page.evaluate((hash) => { location.hash = hash; }, view);
    await waitRunning(paneOf(cc, shell));
    assert.equal(await reattach(cc).count(), 0);
    await shot('takeover-9-back-in-cc.png');
  } finally {
    for (const c of clients) c.close();
  }
}
