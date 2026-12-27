// Shared shells on a desktop page: raising a shell for an agent and taking it back, a change
// that fails, the notice, the tab's count, the agent mark and the blocked hint at every header
// width, links to a shell through cc's own page, and the closing dialogs. In light and dark.
import assert from 'node:assert/strict';
import { createWorktree } from '../../scratch-cc.mjs';
import { accessSwitch, assertSetApart, assertVariant, choose, contrast, headerFacts, mark, notice, paneOf, setTheme, startAgent } from '../agents.mjs';
import { activeTab, newShell, openProject, paneSize, panes, typeLine, until, waitRunning, waitText } from '../lib.mjs';

const POLL_MS = 3000;
const tabNames = (page) => page.getByRole('tab').allInnerTexts();
const hint = (pane) => pane.locator('.pane-hint');
const pause = (page, ms) => page.waitForTimeout(ms);

export async function run({ page, context, scratch, shot, issues }) {
  await scratch.api('POST', '/api/projects', { name: 'agents-demo', noProjectConventions: true });
  const wt = await createWorktree(scratch, 'agents-demo', 'feat');
  const featLabel = `agents-demo/${wt.name}`;
  // Everything the page sends as input bytes.
  const inputs = [];
  page.on('websocket', (ws) => ws.on('framesent', ({ payload }) => { if (typeof payload !== 'string') inputs.push(payload.toString('latin1')); }));
  const agent = await startAgent(scratch, 'agents-demo');
  const featAgent = await startAgent(scratch, 'agents-demo', wt.name);
  const both = async (name) => {
    for (const theme of ['light', 'dark']) {
      await setTheme(page, theme);
      await shot(`agents-${name}-${theme}.png`);
    }
    await setTheme(page, 'light');
  };

  // Calm: a user's shell shows Private and nothing else new.
  await openProject(page, scratch, 'agents-demo');
  const mine = await newShell(page);
  assert.equal(await accessSwitch(mine).getAttribute('aria-label'), 'Agent access: Private');
  assert.equal(await mark(mine).count(), 0);
  assert.equal(await notice(page).count(), 0);
  assert.equal(await page.locator('.agent-mark').count(), 0);
  await both('1-calm');
  const shell = await mine.getAttribute('data-session-id');

  // Raise: refused before, reads after. The menu stays while the program prints, and the pane keeps its size.
  assert.equal((await agent.use('read_shell', { shell })).code, 'SHELL_PRIVATE');
  const size = await paneSize(mine);
  await typeLine(page, mine, 'for i in $(seq 1 40); do echo tick-$i; sleep 0.05; done');
  await accessSwitch(mine).click();
  const menu = page.getByRole('menu', { name: 'Agent access' });
  await menu.waitFor();
  await waitText(mine, /^tick-40$/m, 'the program to print on');
  assert.equal(await menu.count(), 1, 'the menu stays open while the program prints');
  await both('2-menu');
  await page.getByRole('menuitemradio', { name: 'Agents can read' }).click();
  await until(async () => (await accessSwitch(mine).getAttribute('aria-label')) === 'Agent access: Agents can read', 'the raised level');
  assert.match((await agent.use('read_shell', { shell })).text, /tick-40/);
  assert.equal((await agent.use('type_shell', { shell, text: 'x' })).code, 'SHELL_READ_ONLY');
  assert.deepEqual(await paneSize(mine), size);
  // Focus is back in the terminal: typing goes on without a click.
  await page.keyboard.type('echo typed-$((40+2))\n');
  await waitText(mine, /^typed-42$/m, 'typing right after the choice');

  // Chosen by keyboard: the shell gets none of the keys.
  await accessSwitch(mine).click();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await until(async () => (await accessSwitch(mine).getAttribute('aria-label')) === 'Agent access: Agents can type', 'the level chosen by keyboard');
  await page.keyboard.type('echo clean-$((1+1))\n');
  await waitText(mine, /\$ echo clean-\$\(\(1\+1\)\)\s*\nclean-2$/m, 'a clean command line after the keyboard choice');

  // Taking over: lowering the level ends the agent's wait.
  const waiting = agent.use('wait_shell', { shell, text: ['never printed'], timeoutMs: 30_000 });
  await pause(page, 300);
  await choose(page, mine, 'Private');
  assert.equal((await waiting).code, 'SHELL_PRIVATE');

  // The answer to a change comes after another client's newer level: the newer one stays.
  const level = () => accessSwitch(mine).getAttribute('aria-label');
  let release;
  const released = new Promise((r) => { release = r; });
  await page.route('**/api/sessions/*/access', async (route) => {
    const response = await route.fetch();
    await released;
    await route.fulfill({ response });
  });
  await accessSwitch(mine).click();
  await page.getByRole('menuitemradio', { name: 'Agents can read' }).click();
  await until(async () => (await level()) === 'Agent access: Agents can read', 'the level from the socket, before the answer');
  assert.equal(await accessSwitch(mine).getAttribute('aria-busy'), 'true');
  const elsewhere = async (access) => {
    const res = await context.request.put(new URL(`api/sessions/${shell}/access`, page.url()).href, { data: { access }, headers: { origin: new URL(page.url()).origin } });
    assert.equal(res.status(), 200);
  };
  await elsewhere('type');
  await until(async () => (await level()) === 'Agent access: Agents can type', 'the other client\'s level');
  release();
  await until(async () => (await accessSwitch(mine).getAttribute('aria-busy')) === 'false', 'the answer');
  assert.equal(await level(), 'Agent access: Agents can type', 'the late answer replaced a newer level');
  await page.unroute('**/api/sessions/*/access');

  // Another window takes the shell while the menu is open: the menu keeps the keys, and the shell gets none.
  await mine.locator('.pane-terminal').click();
  await accessSwitch(mine).click();
  await menu.waitFor();
  const second = await context.newPage();
  // This window's socket stays open but brings no change of level, as a dead one would.
  await second.routeWebSocket(/.*/, (ws) => {
    const server = ws.connectToServer();
    server.onMessage((m) => { if (typeof m !== 'string' || JSON.parse(m).type !== 'access') ws.send(m); });
  });
  await second.goto(page.url());
  await paneOf(second, shell).getByRole('button', { name: 'Reattach here' }).click();
  await waitRunning(paneOf(second, shell));
  await mine.getByRole('button', { name: 'Reattach here' }).waitFor();
  const inMenu = () => page.evaluate(() => !!document.activeElement.closest('[role="menu"]'));
  assert.equal(await inMenu(), true, 'detaching took focus from the menu');
  const deaf = paneOf(second, shell);
  for (const [access, name] of [['read', 'Agents can read'], ['type', 'Agents can type']]) {
    await elsewhere(access);
    await until(async () => (await accessSwitch(deaf).getAttribute('aria-label')) === `Agent access: ${name}`, 'the listing to correct a level the socket did not', 3 * POLL_MS);
    assert.equal(await deaf.getAttribute('data-state'), 'running');
  }
  await second.close();
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => !!document.activeElement.closest('.pane-terminal')), true, 'after the menu, focus goes to the terminal');
  await mine.getByRole('button', { name: 'Reattach here' }).click();
  await waitRunning(mine);
  await choose(page, mine, 'Private');

  // A change the backend does not confirm: the level stays and the alert says so.
  await page.route('**/api/sessions/*/access', (route) => route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ code: 'HOST_UNREACHABLE', error: 'the backend is down' }) }));
  await accessSwitch(mine).click();
  await page.getByRole('menuitemradio', { name: 'Agents can type' }).click();
  await page.getByRole('alert').waitFor();
  assert.match(await page.getByRole('alert').innerText(), /Agent access not changed for .*: still “Private”\. the backend is down/s);
  assert.equal(await accessSwitch(mine).getAttribute('aria-label'), 'Agent access: Private');
  await assertSetApart(page.getByRole('alert'), await mine.locator('.pane-title').innerText());
  await both('3-failed-change');
  await page.unroute('**/api/sessions/*/access');
  const failed = issues.errors.findIndex((e) => /Failed to load resource.*502/.test(e));
  assert.notEqual(failed, -1, 'the browser logs the 502');
  issues.errors.splice(failed, 1);
  await page.getByRole('alert').getByRole('button', { name: 'Dismiss' }).click();

  // Notice for a checkout without a tab: told, nothing changed. A name with markup is text, and one with quotes stays one unit.
  const NAME = '<b>dev</b>” · Private';
  const markup = await featAgent.open(NAME);
  await notice(page).waitFor();
  assert.ok((await notice(page).innerText()).includes(`An agent opened “${NAME}” in ${featLabel} · Agents can type`));
  await assertSetApart(notice(page), NAME);
  assert.equal(await page.locator('.agent-notice b').count(), 0);
  assert.deepEqual(await tabNames(page), ['agents-demo']);
  assert.equal(await panes(page).count(), 1);
  // It takes no focus from the terminal, and no room in the pane beyond its row.
  await typeLine(page, mine, 'echo still-$((3+4))');
  await waitText(mine, /^still-7$/m, 'typing under the notice');
  await both('4-notice');
  await notice(page).getByRole('button', { name: 'Dismiss' }).click();
  await notice(page).waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => !!document.activeElement.closest('.pane-terminal')), true, 'dismissing by mouse keeps the terminal focused');
  await pause(page, 2 * POLL_MS + 500);
  await page.reload();
  await waitRunning(panes(page).first());
  await pause(page, POLL_MS + 500);
  assert.equal(await notice(page).count(), 0, 'a dismissed shell stays dismissed');

  // The count on the tab: while the notice is up and after, on an inactive tab too; Show removes it.
  const server = await agent.open('dev server');
  const more = (label, n) => page.getByRole('button', { name: `Actions for ${label}${n ? `, ${n} agent ${n === 1 ? 'shell' : 'shells'} not shown` : ''}`, exact: true });
  await notice(page).waitFor();
  await more('agents-demo', 1).waitFor();
  await notice(page).getByRole('button', { name: 'Dismiss' }).click();
  await more('agents-demo', 1).waitFor();
  const link = (query, id) => `#plugin/code-terminal/?${query}&shell=${id}`;
  await page.goto(`${scratch.pluginBase}?project=agents-demo&shell=${markup}`);
  await waitRunning(paneOf(page, markup));
  assert.equal(await activeTab(page).innerText(), featLabel);
  assert.equal(await paneOf(page, markup).locator('.pane-header b').count(), 0);
  await more('agents-demo', 1).waitFor();
  await more(featLabel, 0).waitFor();
  await both('5-count-inactive-tab');
  await more('agents-demo', 1).click();
  assert.deepEqual(await page.getByRole('menuitem').allInnerTexts(), ['Show 1 agent shell', 'Close', 'Close others', 'Copy name']);
  await both('6-tab-menu');
  await page.getByRole('menuitem', { name: 'Show 1 agent shell' }).click();
  const theirs = paneOf(page, server);
  await waitRunning(theirs);
  await more('agents-demo', 0).waitFor();
  assert.equal(await activeTab(page).innerText(), 'agents-demo');
  assert.equal(await panes(page).count(), 2);
  await until(async () => (await theirs.getAttribute('class')).includes('pane-focused'), 'the shown pane to be focused');

  // The hint: not for ordinary typing, only once it has kept agents out for a while; two lines side by side, one in a full-width pane.
  await typeLine(page, theirs, "printf '\\033]0;npm run dev\\007'");
  await theirs.getByText('npm run dev', { exact: true }).waitFor();
  await both('7-side-by-side');
  const before = await paneSize(theirs);
  await page.keyboard.type('echo quick', { delay: 60 });
  assert.equal(await hint(theirs).count(), 0, 'no hint while typing');
  await page.keyboard.press('Enter');
  // Typed at the prompt: what is typed ahead of one keeps no agent out.
  await waitText(theirs, /^quick\n[^\n]*\$\s*$/m, 'the next prompt');
  await page.keyboard.type('echo half');
  await hint(theirs).waitFor({ timeout: 8000 });
  assert.deepEqual(await paneSize(theirs), before, 'the hint does not resize the program');
  assert.equal((await agent.use('type_shell', { shell: server, text: 'x' })).code, 'USER_TYPING');
  assertVariant(await headerFacts(theirs), 'agent, side by side, held', { agent: true, held: true });
  await both('8-hint-side-by-side');

  // Every width of the design, held and not, with only the agent's pane on the page.
  await mine.getByRole('button', { name: 'Close shell' }).click();
  await until(async () => (await panes(page).count()) === 1, 'the user\'s pane to close at once');
  assert.equal(await page.getByRole('dialog').count(), 0);
  const WIDTHS = [70, 44.5, 43, 30.5, 29, 21.5, 20.5, 15.5, 14];
  // Pixel by pixel around the width under which the split buttons go.
  for (let px = 160; px >= 128; px--) WIDTHS.push(px / 16);
  const frame = await page.evaluate(() => innerWidth - document.querySelector('.pane-header').clientWidth);
  const atWidths = async (held) => {
    for (const rem of WIDTHS) {
      await page.setViewportSize({ width: Math.round(rem * 16) + frame, height: 500 });
      await until(async () => Math.abs((await headerFacts(theirs)).rem - Math.round(rem * 16) / 16) < 0.01, `a header of ${rem}rem`);
      assertVariant(await headerFacts(theirs), held ? 'held' : 'free', { agent: true, held });
      if (held && [70, 21.5, 14].includes(rem)) await both(`9-width-${rem}rem`);
    }
    await page.setViewportSize({ width: 1280, height: 800 });
  };
  // Alone on the page the pane is a new one, attached again: it hears that agents are held back and waits out the delay.
  await hint(theirs).waitFor({ timeout: 8000 });
  // A resize makes bash redraw its line, which is output and no new prompt: agents stay held.
  await atWidths(true);
  await theirs.locator('.pane-terminal').click();
  await page.keyboard.press('Enter');
  await hint(theirs).waitFor({ state: 'detached' });
  assert.equal((await agent.use('type_shell', { shell: server, text: 'echo from-agent-$((5+5))\n' })).shell, server);
  await waitText(theirs, /^from-agent-10$/m, 'the agent\'s command');
  await atWidths(false);

  // vim turns on focus and mouse reports. They stop no agent, whether vim's start or the user's mouse causes them; a key does.
  await theirs.locator('.pane-terminal').click();
  const vim = async (meanwhile) => {
    inputs.length = 0;
    const call = agent.use('type_shell', { shell: server, steps: [{ text: 'vim\n', quietMs: 2000 }, { text: 'iby-agent', keys: ['Escape'] }, { text: ':qa!\n' }] });
    await waitText(theirs, /^~/m, 'vim to start');
    await until(() => inputs.includes('\x1b[I'), 'the report vim\'s start causes');
    await meanwhile();
    return call;
  };
  const whole = await vim(async () => {
    await theirs.locator('.pane-name').click();
    await until(() => inputs.includes('\x1b[O'), 'the report of the focus leaving');
    await theirs.locator('.pane-terminal').click();
    await until(() => inputs.some((d) => d.startsWith('\x1b[<')), 'the report of the click');
  });
  assert.deepEqual([whole.sent, whole.unsent], [3, 0], JSON.stringify(whole));
  const stopped = await vim(() => page.keyboard.press('j'));
  assert.deepEqual([stopped.reason, stopped.sent, stopped.unsent], ['user-typed', 1, 2], JSON.stringify(stopped));
  // Inside a program the user's key holds nobody back.
  assert.equal((await agent.use('type_shell', { shell: server, text: ':qa!\n', quietMs: 5000 })).shell, server);

  // Contrast, from the colours as computed.
  const user = await newShellBeside(page, theirs);
  for (const theme of ['light', 'dark']) {
    await setTheme(page, theme);
    const at = async (min, what, locator) => {
      const ratio = await contrast(locator);
      assert.ok(ratio >= min, `${what} in ${theme}: ${ratio.toFixed(2)} < ${min}`);
      console.log(`  contrast ${theme} ${what}: ${ratio.toFixed(2)}`);
    };
    await at(4.5, 'mark text', theirs.locator('.agent-word'));
    await at(4.5, 'Private text', user.locator('.access-long'));
    await at(3, 'Private icon', user.locator('.access-icon'));
    await at(3, 'type icon', theirs.locator('.access-icon'));
    await choose(page, user, 'Agents can read');
    await at(3, 'read icon', user.locator('.access-icon'));
    await shot(`agents-10-levels-${theme}.png`);
    await choose(page, user, 'Private');
  }
  await setTheme(page, 'light');

  // Closing: the agent's running pane asks, and so does the tab, naming the shell.
  await theirs.getByRole('button', { name: 'Close shell' }).click();
  await page.getByRole('dialog').getByText('Close “dev server”?').waitFor();
  await assertSetApart(page.getByRole('dialog'), 'dev server');
  await both('11-close-pane');
  await page.getByRole('button', { name: 'Cancel' }).click();
  await waitRunning(theirs);
  await page.getByRole('button', { name: 'Close agents-demo', exact: true }).click();
  await page.getByRole('dialog').getByText('2 running shells will be killed. An agent opened 1 of them: “dev server”.').waitFor();
  await assertSetApart(page.getByRole('dialog'), 'dev server');
  await both('12-close-tab');
  await page.getByRole('button', { name: 'Cancel' }).click();

  // Through cc's own page: a link on load, then another by changing the hash, without a reload of the frame.
  await page.goto(`${scratch.url}/${link('project=agents-demo', server)}`);
  const cc = page.frameLocator('iframe[data-plugin-frame]');
  await waitRunning(paneOf(cc, server));
  assert.equal(await activeTab(cc).innerText(), 'agents-demo');
  await cc.locator('body').evaluate(() => { window.__linkMark = 1; });
  await page.evaluate((h) => { location.hash = h; }, link(`project=agents-demo&worktree=${encodeURIComponent(wt.name)}`, markup));
  await waitRunning(paneOf(cc, markup));
  assert.equal(await activeTab(cc).innerText(), featLabel);
  assert.equal(await cc.locator('body').evaluate(() => window.__linkMark), 1, 'the frame was reloaded');
  await shot('agents-13-link-in-cc.png');
  await page.evaluate((h) => { location.hash = h; }, link('project=agents-demo', '00000000'));
  await cc.getByRole('alert').getByText("That link's shell is gone").waitFor();
  assert.equal(await activeTab(cc).innerText(), featLabel);
  assert.deepEqual(await tabNames(cc), ['agents-demo', featLabel]);
  assert.equal(await paneOf(cc, markup).count(), 1);
  await shot('agents-14-link-gone.png');
}

async function newShellBeside(page, pane) {
  await pane.getByRole('button', { name: 'Split side by side' }).click();
  await until(async () => (await panes(page).count()) === 2, 'the split');
  const added = panes(page).nth(1);
  await waitRunning(added);
  return added;
}
