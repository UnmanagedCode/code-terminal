// What the `agents` and `agents-mobile` scenarios share: an agent's side of a shell, and
// checks of the pane header against its real layout and colours.
import assert from 'node:assert/strict';
import { startSession, useTool } from '../scratch-cc.mjs';
import { until } from './lib.mjs';

// A session that may open and type (cc starts one in plan mode unless told otherwise).
export async function startAgent(scratch, project, worktree) {
  const { sessionId } = await startSession(scratch, { mode: 'bypassPermissions', project, ...(worktree ? { worktree } : {}) });
  const use = (tool, args) => useTool(scratch, sessionId, tool, args);
  return {
    sessionId,
    use,
    async open(name) {
      const r = await use('open_shell', { name });
      assert.ok(r.shell, JSON.stringify(r));
      return r.shell;
    },
  };
}

export const paneOf = (page, shell) => page.locator(`section.pane[data-session-id="${shell}"]`);
export const accessSwitch = (scope) => scope.getByRole('button', { name: /^Agent access: / });
export const mark = (pane) => pane.getByRole('img', { name: 'Opened by an agent' });
export const notice = (page) => page.getByRole('status').filter({ hasText: 'An agent opened' });
export const setTheme = (page, theme) => page.evaluate((t) => document.documentElement.classList.toggle('dark', t === 'dark'), theme);

// Raises or lowers a shell's level as the user does; resolves once the switch shows it confirmed.
export async function choose(page, pane, label, press = (l) => l.click()) {
  await press(accessSwitch(pane));
  await press(page.getByRole('menuitemradio', { name: label, exact: true }));
  await until(async () => (await accessSwitch(pane).getAttribute('aria-label')).startsWith(`Agent access: ${label}`), `the switch to show ${label}`);
}

// Inside one of the page's sentences, `name` is painted as a unit of its own.
export async function assertSetApart(sentence, name) {
  const looks = await sentence.locator('bdi').filter({ hasText: name }).evaluate((el) => {
    const [own, around] = [getComputedStyle(el), getComputedStyle(el.parentElement)];
    return { text: el.textContent, clear: own.backgroundColor === 'rgba(0, 0, 0, 0)', same: own.backgroundColor === around.backgroundColor };
  });
  assert.deepEqual(looks, { text: name, clear: false, same: false });
}

// The header's layout, measured: its width in rem, and what a check needs to know of each part.
export const headerFacts = (pane) => pane.locator('.pane-header').evaluate((header) => {
  const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
  const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
  const shown = (sel) => [...header.querySelectorAll(sel)].filter((el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible');
  const part = (sel) => { const [el] = shown(sel); return el ? { ...box(el), text: el.innerText, cut: el.scrollWidth > el.clientWidth } : null; };
  const bar = header.querySelector('.pane-bar');
  return {
    rem: header.clientWidth / rem, header: box(header), overflow: bar.scrollWidth > bar.clientWidth,
    mark: part('.agent-mark'), word: part('.agent-word'), name: part('.pane-name'), title: part('.pane-title'), access: part('.access-switch'),
    long: part('.access-long'), short: part('.access-short'), badge: part('.access-switch .access-badge'), observerBadge: part('.observer-button .access-badge'), hint: part('.pane-hint'), hintText: part('.hint-text'),
    why: part('.hint-why'), remedy: part('.hint-remedy'), close: part('button[aria-label="Close shell"]'), splits: shown('.pane-split').length,
    observer: part('.observer-button'), observerLong: part('.observer-long'), observerCount: part('.observer-count'),
  };
});

// Every part that must be there lies whole inside the header, and no two parts overlap.
export function assertFits(f, what, { agent }) {
  assert.equal(f.overflow, false, `${what}: the header overflows`);
  const parts = Object.entries({ mark: f.mark, hint: f.hint, observer: f.observer, access: f.access, close: f.close }).filter(([, b]) => b);
  // The narrowest observed header has no room for the mark beside a finger-wide button.
  if (agent && !(f.observer && f.rem < 9.5)) assert.ok(f.mark, `${what}: no agent mark`);
  assert.ok(f.access && f.close, `${what}: the switch or Close is missing`);
  for (const [name, b] of parts) {
    assert.ok(b.left >= f.header.left && b.right <= f.header.right && b.top >= f.header.top - 0.5 && b.bottom <= f.header.bottom + 0.5, `${what}: ${name} leaves the header ${JSON.stringify({ b, header: f.header })}`);
  }
  const inOrder = parts.map(([, b]) => b).sort((a, b) => a.left - b.left);
  for (let i = 1; i < inOrder.length; i++) assert.ok(inOrder[i].left >= inOrder[i - 1].right - 0.5, `${what}: parts overlap`);
  // The badge sits on the switch's corner, clear of the text before it.
  for (const text of [f.hintText, f.name, f.title]) {
    for (const badge of [f.badge, f.observerBadge]) if (badge && text) assert.ok(badge.left >= text.right, `${what}: the badge covers text`);
  }
  if (f.hintText) assert.equal(f.hintText.cut, false, `${what}: the hint is cut off`);
}

// What the header shows at its width, per the design's table.
// `observed`: how many observe the shell. `paused`: whether one of them holds the terminal paused.
export function assertVariant(f, what, { agent, held, observed = 0, paused = false }) {
  // A header with both the hint and an observer gives up its long labels and the hint earlier.
  const both = held && observed > 0;
  const wide = f.rem >= (both ? 36 : 30);
  const at = `${what} (${f.rem.toFixed(1)}rem)`;
  assertFits(f, at, { agent });
  if (agent) assert.equal(!!f.word, wide, `${at}: the mark's word`);
  assert.deepEqual([!!f.long, !!f.short], [wide, !wide && f.rem >= 15], `${at}: the switch's label`);
  assert.equal(!!f.badge, held && !wide, `${at}: the pause badge`);
  assert.equal(!!f.hint, held && f.rem >= (both ? 25 : 21), `${at}: the hint`);
  if (f.hint) {
    const before = f.name ?? f.mark;
    if (before) assert.ok(f.hint.left - before.right <= f.header.height, `${at}: the hint does not follow what it is about`);
    const lines = f.remedy.top >= f.why.bottom - 1 ? 2 : 1;
    assert.equal(lines, f.rem >= (both ? 52 : 44) ? 1 : 2, `${at}: the hint's lines`);
  }
  assert.equal(!!f.observer, observed > 0, `${at}: the observers' button`);
  if (observed > 0) assert.deepEqual([!!f.observerLong, !!f.observerCount], [f.rem >= (held ? 60 : 44), f.rem < (held ? 60 : 44)], `${at}: the observers' label`);
  assert.equal(!!f.observerBadge, paused, `${at}: the observers' pause badge`);
  assert.equal(f.splits, f.rem >= (observed > 0 ? 15 : 9.5) ? 2 : 0, `${at}: the split buttons`);
  assert.equal(f.header.height, 32, `${at}: the header's height`);
}

// WCAG contrast of `el`'s colour (or its `prop`) against what is painted behind it.
export const contrast = (locator, prop = 'color') => locator.evaluate((el, p) => {
  const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const paint = (colors) => {
    ctx.clearRect(0, 0, 1, 1);
    for (const c of colors) { ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1); }
    return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3);
  };
  const behind = [];
  // A border lies on its element's surroundings, everything else on the element's own background too.
  for (let e = p.startsWith('border') ? el.parentElement : el; e; e = e.parentElement) behind.unshift(getComputedStyle(e).backgroundColor);
  const light = (rgb) => {
    const [r, g, b] = rgb.map((v) => { const s = v / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [a, b] = [light(paint([...behind, getComputedStyle(el)[p]])), light(paint(behind))].sort((x, y) => y - x);
  return (a + 0.05) / (b + 0.05);
}, prop);
