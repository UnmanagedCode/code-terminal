// The shell link through the whole page: which tab, pane and focus it leads to, and what it leaves alone.
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Pane } from '../layout/tree';

vi.mock('../terminal/TerminalPane', () => ({
  TerminalPane: ({ pane, focused }: { pane: Pane; focused: boolean }) => <section aria-label={`shell ${pane.sessionId}`} data-focused={focused} />,
}));
const { App } = await import('../App');

const A = '0b7c1f5e-3c1a-4c1e-9d2a-1f2e3d4c5b6a';
const F = '1c8d2a6f-4d2b-4d2f-8e3b-2a3f4e5d6c7b';
const F2 = '2d9e3b70-5e3c-4e30-9f4c-3b40f5e6d7c8';
const GONE = '3eaf4c81-6f4d-4f41-8a5d-4c51a6f7e8d9';
const row = (id: string, worktree: string | null, kind = 'running') =>
  ({ id, ordinal: 1, project: 'alpha', worktree, state: { kind }, title: '', access: 'type', openedBy: 'agent', name: `n-${id.slice(0, 4)}` });
const project = { name: 'alpha', path: '/p', system: 'local', remoteId: null, workspace: null, terminal: { state: 'available' }, worktrees: ['feat', 'other'].map((name) => ({ name, path: `/w/${name}`, branch: null })) };

let requests: string[];
let bodies: string[];
let layouts: Record<string, unknown>;
let sessions: unknown[];
// Answers `api/sessions` when set: a test decides when, in what order, or that it fails.
let listing: (() => Promise<Response>) | null;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

beforeEach(() => {
  requests = [];
  bodies = [];
  layouts = { 'api/layouts/alpha': { kind: 'pane', id: 'pa', sessionId: A } };
  sessions = [row(A, null), row(F, 'feat'), row(F2, 'other', 'exited')];
  listing = null;
  localStorage.setItem('code-terminal:tabs', JSON.stringify({ open: [{ project: 'alpha', worktree: null }], active: 0 }));
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    requests.push(`${init.method ?? 'GET'} ${url}`);
    if (typeof init.body === 'string') bodies.push(init.body);
    if (url === 'api/projects') return json(200, { projects: [project] });
    if (url === 'api/sessions') return listing ? listing() : json(200, { sessions });
    if (url.startsWith('api/layouts/') && !init.method?.startsWith('P')) return json(200, { tree: layouts[url] ?? null });
    return new Response(null, { status: 204 });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); history.replaceState(null, '', '/'); });

const at = (search: string) => history.replaceState(null, '', search);
const follow = (search: string) => act(async () => { at(search); window.dispatchEvent(new PopStateEvent('popstate')); });
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const active = () => screen.getByRole('tab', { selected: true }).textContent;
const shells = () => screen.queryAllByRole('region').map((r) => r.getAttribute('aria-label')!.slice('shell '.length));
const tabs = () => screen.getAllByRole('tab').map((t) => t.textContent);
const loaded = async () => { at('?project=alpha'); render(<App />); await screen.findByRole('region'); };

// Invariant: a link leads to its shell's own checkout and pane, on load and in an open page, whatever checkout the URL names.
test.each([
  ['on load', async (search: string) => { at(search); render(<App />); }],
  ['in an open page', async (search: string) => { await loaded(); await follow(search); }],
])('a link opens the shell\'s checkout and shows the shell %s, even when the URL names another checkout', async (_n, go) => {
  await go(`?project=alpha&worktree=other&shell=${F}`);
  await waitFor(() => expect(shells()).toEqual([F]));
  expect(active()).toBe('alpha/feat');
  expect(tabs()).toEqual(['alpha', 'alpha/feat']);
  expect(screen.getByRole('region').dataset.focused).toBe('true');
  // The URL follows in an effect, after the pane is on the page.
  await waitFor(() => expect(location.search).toBe('?project=alpha&worktree=feat'));
});

// Invariant: a shell that has a pane is focused, not given another.
test('a link to a shell with a pane focuses that pane', async () => {
  layouts['api/layouts/alpha?worktree=feat'] = { kind: 'split', dir: 'row', ratio: 0.5, a: { kind: 'pane', id: 'x', sessionId: A }, b: { kind: 'pane', id: 'y', sessionId: F } };
  await loaded();
  await follow(`?project=alpha&shell=${F}`);
  await waitFor(() => expect(shells()).toEqual([A, F]));
  await settle();
  await waitFor(() => expect(screen.getAllByRole('region').map((r) => r.dataset.focused)).toEqual(['false', 'true']));
});

// Invariant: an ended shell can still be read, so its link works.
test('a link to an ended shell shows it', async () => {
  await loaded();
  await follow(`?project=alpha&shell=${F2}`);
  await waitFor(() => expect(shells()).toEqual([F2]));
});

// Invariant: a link that leads nowhere says so and changes nothing, and its value goes nowhere.
test.each([
  ['a shell that is gone', GONE, null, /shell is gone/],
  ['markup', encodeURIComponent('<img src=x>'), null, /shell is gone/],
  ['a failed listing', F, async () => json(502, { code: 'X', error: 'backend is down' }), /backend is down/],
])('%s: an alert, and tabs, panes and URL stay', async (_n, value, answer, text) => {
  await loaded();
  listing = answer;
  await follow(`?project=alpha&worktree=feat&shell=${value}`);
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toMatch(text);
  expect(alert.textContent).not.toContain(decodeURIComponent(value));
  expect(tabs()).toEqual(['alpha']);
  expect(shells()).toEqual([A]);
  expect(location.search).toBe('?project=alpha');
  window.dispatchEvent(new Event('pagehide'));
  expect([...requests, ...bodies].filter((r) => r.includes(value) || r.includes('img'))).toEqual([]);
});

// Invariant: a freshly loaded link attaches to no shell of the restored tab before it knows which tab is wanted.
test('on load the restored tab\'s panes wait for the answer; in an open page they stay', async () => {
  let answer!: () => void;
  listing = () => new Promise((r) => { answer = () => r(json(200, { sessions })); });
  at(`?shell=${F}`);
  render(<App />);
  await settle();
  expect(screen.getByRole('status').textContent).toBe('Opening the linked shell…');
  expect(shells()).toEqual([]);
  cleanup();
  listing = null;
  await loaded();
  listing = () => new Promise(() => {});
  await follow(`?shell=${F}`);
  expect(shells()).toEqual([A]);
  void answer;
});

// The page with two tabs, and a link to F whose listing the test answers.
async function pendingLink() {
  localStorage.setItem('code-terminal:tabs', JSON.stringify({ open: [{ project: 'alpha', worktree: null }, { project: 'alpha', worktree: 'other' }], active: 0 }));
  await loaded();
  const answers: Array<() => Promise<void>> = [];
  listing = () => new Promise((r) => { answers.push(() => act(async () => r(json(200, { sessions })))); });
  await follow(`?shell=${F}`);
  return answers;
}

// Invariant: a late answer never pulls the user from a tab they chose.
test('a tab action of the user\'s cancels a link still being looked up', async () => {
  const answers = await pendingLink();
  fireEvent.click(screen.getByRole('tab', { name: 'alpha/other' }));
  for (const a of [...answers]) await a();
  await settle();
  expect(active()).toBe('alpha/other');
  expect(tabs()).toEqual(['alpha', 'alpha/other']);
});

// Invariant: the latest link wins, whatever order the answers come in.
test('of two links only the later one is followed', async () => {
  const answers = await pendingLink();
  const first = answers.length;
  await follow(`?shell=${F2}`);
  for (const a of answers.slice(first).concat(answers.slice(0, first))) await a();
  await waitFor(() => expect(active()).toBe('alpha/other'));
  await settle();
  expect(tabs()).toEqual(['alpha', 'alpha/other']);
});

// Invariant: a link and cc's "Open terminal" replace each other: only the later request takes effect.
test('a menu target that arrives later drops the link', async () => {
  const answers = await pendingLink();
  await follow('?ccProject=alpha&ccWorktree=other');
  for (const a of [...answers]) await a();
  await settle();
  expect(active()).toBe('alpha/other');
  expect(tabs()).toEqual(['alpha', 'alpha/other']);
});

// Invariant: following a link leaves one history entry, the new tab's, and none that holds the link.
test('Back does not repeat a link', async () => {
  await loaded();
  const push = vi.spyOn(history, 'pushState');
  await follow(`?project=alpha&shell=${F}`);
  await waitFor(() => expect(active()).toBe('alpha/feat'));
  await waitFor(() => expect(push).toHaveBeenCalled());
  // Time for a second entry, which there must not be.
  await settle();
  expect(push.mock.calls.map((c) => c[2])).toEqual(['?project=alpha&worktree=feat']);
  cleanup();
  push.mockClear();
  at(`?project=alpha&shell=${GONE}`);
  render(<App />);
  await screen.findByRole('alert');
  expect(push).not.toHaveBeenCalled();
  expect(location.search).toBe('?project=alpha&worktree=feat');
  push.mockRestore();
});
