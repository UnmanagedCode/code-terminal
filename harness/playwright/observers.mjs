// What the `observers` and `observers-mobile` scenarios share: agents that
// observe a user's shell, and a flood that fills an observer's buffer.
import assert from 'node:assert/strict';
import { assertVariant, choose, headerFacts, setTheme, startAgent } from './agents.mjs';
import { newShell, openProject, panes, typeLine, until, waitRunning, waitText } from './lib.mjs';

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
  await press(observerButton(pane));
  await menuOf(page).getByText('The terminal is paused for it').first().waitFor();
  await both('4-paused-menu');
  await press(stops(page).first());
  await until(async () => (await banners(page).count()) === 1, 'one banner');
  await press(banners(page).getByRole('button', { name: 'Stop observing' }));
  await until(async () => (await banners(page).count()) === 0 && (await observerButton(pane).count()) === 0, 'no observer left');
  await waitText(pane, /^DONE-2$/m, 'the flood to run to its end', 120000);
  await both('5-resumed');
  return { pane, shell, start: () => start(agents[0]), headers, both };
}

export async function splitAndCheck(page, pane, how, press) {
  const before = await panes(page).count();
  await press(pane.getByRole('button', { name: how }));
  await until(async () => (await panes(page).count()) === before + 1, 'the split pane');
  await waitRunning(panes(page).nth(before));
}
