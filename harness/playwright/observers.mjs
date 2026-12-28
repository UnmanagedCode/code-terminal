// What the `observers` and `observers-mobile` scenarios share: agents that
// observe a user's shell, and a flood that fills an observer's buffer.
import assert from 'node:assert/strict';
import { accessSwitch, assertVariant, choose, headerFacts, paneOf, setTheme, startAgent } from './agents.mjs';
import { newShell, openProject, panes, typeLine, until, waitRunning } from './lib.mjs';

export const observerButton = (scope) => scope.getByRole('button', { name: /^Observed by / });
export const banners = (page) => page.getByRole('status').filter({ hasText: 'Paused:' });
export const menuOf = (page) => page.getByRole('menu', { name: 'Observers' });
const stops = (page) => page.getByRole('menuitem', { name: 'Stop observing' });
// Past the 64 Mi characters an observer's buffer holds, ending in a line that shows the program ran to its end.
const FLOOD = "head -c 70000000 /dev/zero | tr '\\0' x | fold -w 200; echo; echo DONE-$((1+1))";

export async function observe({ page, scratch, shot, project, prefix, press = (l) => l.click(), check = async () => {} }) {
  await scratch.api('POST', '/api/projects', { name: project, noProjectConventions: true });
  const agents = [await startAgent(scratch, project), await startAgent(scratch, project)];
  const both = async (name) => {
    for (const theme of ['light', 'dark']) {
      await setTheme(page, theme);
      await shot(`${prefix}-${name}-${theme}.png`);
    }
    await setTheme(page, 'light');
  };
  await openProject(page, scratch, project);
  const pane = await newShell(page);
  await choose(page, pane, 'Agents can read', press);
  const shell = await pane.getAttribute('data-session-id');
  assert.equal(await observerButton(pane).count(), 0, 'no button without observers');
  const start = async (agent) => {
    const r = await agent.use('observe_shell', { shell, wake: 'output', quietMs: 60000 });
    assert.equal(r.observing, true, JSON.stringify(r));
  };
  const headers = async (what, observers, paused = false) => {
    for (const p of await panes(page).all()) {
      const observed = (await p.getAttribute('data-session-id')) === shell ? observers : 0;
      assertVariant(await headerFacts(p), what, { agent: false, held: false, observed, paused: paused && observed > 0 });
    }
  };

  await start(agents[0]);
  await observerButton(pane).waitFor();
  await headers('one observer', 1);
  await both('1-one');
  await start(agents[1]);
  await until(async () => (await observerButton(pane).getAttribute('aria-label')).includes(', '), 'two observers');
  await headers('two observers', 2);
  await press(observerButton(pane));
  await menuOf(page).waitFor();
  assert.equal(await stops(page).count(), 2);
  await check(menuOf(page));
  await both('2-menu');
  await press(stops(page).nth(1));
  await until(async () => !(await observerButton(pane).getAttribute('aria-label')).includes(', '), 'one observer again');

  // Paused: the banner names the observer, the program stands still, and Stop resumes it.
  await start(agents[1]);
  await typeLine(page, pane, FLOOD);
  await until(async () => (await banners(page).count()) === 2, 'both banners', 180000);
  assert.match(await banners(page).first().innerText(), /^Paused: waiting for .+ to read the output\. Keys may wait until it resumes\./);
  assert.match(await observerButton(pane).getAttribute('aria-label'), /, terminal paused$/);
  await headers('paused', 2, true);
  await both('3-paused');
  // Short and narrow panes: the banners stay in the pane's body, and each button can be brought up and pressed.
  const full = page.viewportSize();
  for (const [width, height] of [[360, 200], [200, 260], [180, 180]]) {
    await page.setViewportSize({ width, height });
    const [body, box] = await Promise.all([pane.locator('.pane-body').boundingBox(), pane.locator('.pane-banners').boundingBox()]);
    assert.ok(box.y >= body.y - 0.5 && box.y + box.height <= body.y + body.height + 0.5, `${width}x${height}: the banners leave the body ${JSON.stringify({ body, box })}`);
    for (const stop of await banners(page).getByRole('button', { name: 'Stop observing' }).all()) await stop.click({ trial: true, timeout: 5000 });
    await shot(`${prefix}-3-paused-${width}x${height}.png`);
  }
  await page.setViewportSize(full);
  await press(observerButton(pane));
  await menuOf(page).getByText('The terminal is paused for it').first().waitFor();
  await both('4-paused-menu');
  await press(stops(page).first());
  await until(async () => (await banners(page).count()) === 1, 'one banner');
  // A banner's button, pressed while the terminal has no focus, gives it none: no soft keyboard.
  await page.evaluate(() => document.activeElement.blur());
  await press(banners(page).getByRole('button', { name: 'Stop observing' }));
  assert.equal(await page.evaluate(() => !!document.activeElement.closest('.pane-terminal')), false, 'the banner\'s button focused the terminal');
  await until(async () => (await banners(page).count()) === 0 && (await observerButton(pane).count()) === 0, 'no observer left');
  // Asked of the shell's log: the prompt redrawn after the resizes above can paint over the line on screen.
  await until(async () => {
    const { position } = await agents[0].use('read_shell', { shell });
    return (await agents[0].use('read_shell', { shell, since: position - 2000 })).text.includes('\nDONE-2\n');
  }, 'the flood to run to its end', 120000);
  await both('5-resumed');
  return { agents, pane, shell, start: () => start(agents[0]), headers, both };
}

// Header widths in rem, down to the narrowest a pane gets, with both sides of each breakpoint
// and the widths of common phones and split panes.
const WIDTHS = [70, 60, 59.5, 52, 51.5, 50, 45.125, 44, 43.5, 40, 36, 35.5, 31.25, 30, 29.5, 25, 24.5, 23.4375, 22.5, 21, 20.5, 18.75, 15, 14.5, 14, 11, 10, 9.5, 9, 8.125, 8];

// The hint "Agents can't type yet" and an observer in one header: on a shell the user opened
// and on one an agent opened, with a short and a long observer name, at every width.
export async function sweepHeld({ page, scratch, shot, agents, press = (l) => l.click(), prefix }) {
  const [watcher, opener] = agents;
  const { sessionId } = watcher;
  const rename = (title) => scratch.api('PUT', `/api/sessions/${sessionId}/title`, { title });
  const viewport = page.viewportSize();
  // The user's shell is the first pane; the other panes of the steps before are closed.
  let pane = panes(page).first();
  const alone = async () => {
    const id = await pane.getAttribute('data-pane-id');
    const others = panes(page).locator(`xpath=self::*[@data-pane-id!="${id}"]`);
    while (await others.count()) {
      const n = await others.count();
      await press(others.last().getByRole('button', { name: 'Close shell' }));
      await until(async () => (await others.count()) < n, 'a pane to close');
    }
  };
  for (const agentOpened of [false, true]) {
    if (agentOpened) {
      const theirs = await opener.open('a dev server with a rather long name');
      await page.goto(`${scratch.pluginBase}?project=observed-demo&shell=${theirs}`);
      pane = paneOf(page, theirs);
      await waitRunning(pane);
    }
    await alone();
    const shell = await pane.getAttribute('data-session-id');
    if (!(await accessSwitch(pane).getAttribute('aria-label')).startsWith('Agent access: Agents can type')) await choose(page, pane, 'Agents can type', press);
    const r = await watcher.use('observe_shell', { shell, wake: 'output', quietMs: 60000 });
    assert.equal(r.observing, true, JSON.stringify(r));
    await observerButton(pane).waitFor();
    await press(pane.locator('.pane-terminal'));
    await page.keyboard.type('echo half');
    // A narrow header hides the hint, so wait for it to be there, not to be seen.
    await pane.locator('.pane-hint').waitFor({ state: 'attached', timeout: 8000 });
    const frame = viewport.width - await pane.locator('.pane-header').evaluate((h) => h.clientWidth);
    for (const label of ['w', 'refactoring the release pipeline and its many integration tests']) {
      await rename(label);
      await until(async () => (await observerButton(pane).getAttribute('aria-label')).includes(label), `the label ${label}`);
      for (const rem of WIDTHS) {
        await page.setViewportSize({ width: Math.round(rem * 16) + frame, height: viewport.height });
        await until(async () => Math.abs((await headerFacts(pane)).rem - rem) < 0.04, `a header of ${rem}rem`).catch(async (e) => {
          throw new Error(`${e.message}; it is ${(await headerFacts(pane)).rem}rem, frame ${frame}, ${await panes(page).count()} panes, ${label}`);
        });
        const facts = await headerFacts(pane);
        assertVariant(facts, `held and observed, ${agentOpened ? 'agent' : 'user'} shell, ${label.length > 1 ? 'long' : 'short'} name`, { agent: agentOpened, held: true, observed: 1 });
        if (label.length > 1 && [50, 31.25, 22.5, 8.125].includes(rem)) await shot(`${prefix}-held-${agentOpened ? 'agent' : 'user'}-${Math.round(rem * 16)}px.png`);
      }
      await page.setViewportSize(viewport);
    }
    await press(pane.locator('.pane-terminal'));
    await page.keyboard.press('Control+c');
    await press(observerButton(pane));
    await press(menuOf(page).getByRole('menuitem', { name: 'Stop observing' }));
    await observerButton(pane).waitFor({ state: 'detached' });
  }
}

export async function splitAndCheck(page, pane, how, press) {
  const before = await panes(page).count();
  await press(pane.getByRole('button', { name: how }));
  await until(async () => (await panes(page).count()) === before + 1, 'the split pane');
  await waitRunning(panes(page).nth(before));
}
