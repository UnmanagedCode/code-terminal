import { afterEach, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Pane } from './layout/tree';
import type { PaneShell } from './terminal/TerminalPane';

// What the pane knows of its shell: a running shell of the user's, unless a test says otherwise.
let shellOf: (pane: Pane) => PaneShell | null = () => ({ openedBy: 'user', name: null, running: true });

// The pane's own behaviour is TerminalPane.test.tsx's; here it only needs a Close and a name.
vi.mock('./terminal/TerminalPane', () => ({
  TerminalPane: ({ pane, checkout, focused, onFocus, onClose }: { pane: Pane; focused: boolean; checkout: { project: string; worktree: string | null }; onFocus(): void; onClose(shell: PaneShell | null): void }) => (
    <section aria-label={`pane ${pane.id}`} onMouseDown={onFocus} data-focused={focused} data-checkout={`${checkout.project}/${checkout.worktree ?? ''}`}>
      <button type="button" onClick={() => onClose(shellOf(pane))}>{`Close ${pane.id}`}</button>
    </section>
  ),
}));
const { App } = await import('./App');

// Unmount while the test's fetch stub is still in place: the App flushes pending saves on unmount.
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  history.replaceState(null, '', '/');
  localStorage.clear();
  shellOf = () => ({ openedBy: 'user', name: null, running: true });
});

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const S1 = '0b7c1f5e';
const S2 = '1c8d2a6f';
const S3 = '2d9e3b70';
const NEW = '3eaf4c81';
const p1: Pane = { kind: 'pane', id: 'p1', sessionId: S1 };
const p2: Pane = { kind: 'pane', id: 'p2', sessionId: S2 };
const two = { kind: 'split', dir: 'row', ratio: 0.5, a: p1, b: p2 };

const project = (name: string, worktrees: string[] = [], terminal: unknown = { state: 'available' }) => ({
  name, path: `/p/${name}`, system: 'local', remoteId: null, workspace: null, terminal,
  worktrees: worktrees.map((w) => ({ name: w, path: `/w/${w}`, branch: null })),
});
const info = (id: string, ordinal: number, worktree: string | null = null, kind = 'running') =>
  ({ id, ordinal, project: 'alpha', worktree, state: { kind }, title: '', access: 'private', openedBy: 'user', name: null, observers: [] });

type Call = { url: string; init: RequestInit };
type HostOpts = {
  // A function is asked on every listing, so a later listing can differ (or resolve late).
  projects?: unknown[] | (() => unknown[] | Promise<unknown[]>);
  projectsStatus?: () => number;
  // Layout answers by URL; anything else is the empty layout.
  layouts?: Record<string, unknown>;
  listed?: unknown[];
  deleteStatus?: number;
  checkoutStatus?: number;
  create?: () => Promise<string>;
};

function host(o: HostOpts = {}) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    const method = init.method ?? 'GET';
    if (url === 'api/projects') {
      const status = o.projectsStatus?.() ?? 200;
      if (status !== 200) return json(status, { code: 'HOST_UNREACHABLE', error: 'code-conductor is unreachable' });
      const list = typeof o.projects === 'function' ? await o.projects() : o.projects;
      return json(200, { projects: list ?? [project('alpha', ['feat'])] });
    }
    if (url.startsWith('api/layouts/') && method === 'GET') return json(200, { tree: o.layouts?.[url] ?? null });
    if (url === 'api/sessions' && method === 'GET') return json(200, { sessions: o.listed ?? [] });
    if (url === 'cct.py') return new Response("DEFAULT_ENDPOINT = 'http://127.0.0.1:8787'\n");
    if (url === 'api/sessions' && method === 'POST') return json(201, { id: o.create ? await o.create() : NEW });
    if (url.startsWith('api/checkouts/') && method === 'DELETE' && o.checkoutStatus) return json(o.checkoutStatus, { code: 'HOST_UNREACHABLE', error: 'code-conductor is unreachable' });
    if (url.startsWith('api/sessions/') && method === 'DELETE' && o.deleteStatus) return json(o.deleteStatus, { code: 'HOST_UNREACHABLE', error: 'code-conductor is unreachable' });
    return new Response(null, { status: 204 });
  }));
  return calls;
}

const puts = (calls: Call[]) => calls.filter((c) => c.init.method === 'PUT');
const deletes = (calls: Call[]) => calls.filter((c) => c.init.method === 'DELETE').map((c) => c.url);
const listings = (calls: Call[]) => calls.filter((c) => c.url === 'api/sessions' && (c.init.method ?? 'GET') === 'GET').length;
const at = (search: string) => history.replaceState(null, '', search);

// Invariant: standalone page.
test('standalone (no code-conductor behind the backend) the page says to open it through code-conductor', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => json(503, { code: 'HOST_UNAVAILABLE', error: 'Code Terminal works only when opened through code-conductor' })));
  render(<App />);
  expect(await screen.findByRole('heading', { name: 'Code Terminal' })).toBeTruthy();
  expect(await screen.findByText(/open it through code-conductor/i)).toBeTruthy();
});

// Invariant: the old and new route forms each open the right checkout and load its own layout.
test('?project=alpha opens the main checkout tab and loads api/layouts/alpha; &worktree=feat loads that worktree\'s layout', async () => {
  const calls = host({ layouts: { 'api/layouts/alpha': p1, 'api/layouts/alpha?worktree=feat': p2 } });
  at('?project=alpha');
  render(<App />);
  expect(await screen.findByRole('region', { name: 'pane p1' })).toBeTruthy();
  expect(screen.getByRole('tab', { name: 'alpha' }).getAttribute('aria-selected')).toBe('true');
  expect(calls.some((c) => c.url === 'api/layouts/alpha')).toBe(true);
  cleanup();
  at('?project=alpha&worktree=feat');
  render(<App />);
  expect(await screen.findByRole('region', { name: 'pane p2' })).toBeTruthy();
  expect(screen.getByRole('tab', { name: 'alpha/feat' }).getAttribute('aria-selected')).toBe('true');
  expect(calls.some((c) => c.url === 'api/layouts/alpha?worktree=feat')).toBe(true);
});

// Invariant: the open tabs survive a reload and the URL's checkout is the active one.
test('tabs are restored after a remount, and the URL\'s checkout is the active tab', async () => {
  host();
  at('?project=alpha');
  const first = render(<App />);
  await screen.findByRole('tab', { name: 'alpha' });
  fireEvent.click(screen.getByRole('button', { name: 'Open checkout' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Show checkouts of alpha' }));
  fireEvent.click(within(screen.getByRole('list', { name: 'Checkouts of alpha' })).getByRole('button', { name: /feat/ }));
  await waitFor(() => expect(screen.getByRole('tab', { name: 'alpha/feat' }).getAttribute('aria-selected')).toBe('true'));
  first.unmount();
  at('?project=alpha');
  render(<App />);
  expect(screen.getByRole('tab', { name: 'alpha/feat' })).toBeTruthy();
  expect(screen.getByRole('tab', { name: 'alpha' }).getAttribute('aria-selected')).toBe('true');
});

// Invariant: no lost layout on reload.
test('a layout save still in its debounce is sent, surviving unload, when the page is hidden', async () => {
  const calls = host({ layouts: { 'api/layouts/alpha': two } });
  at('?project=alpha');
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'Close p2' }));
  expect(puts(calls)).toEqual([]);
  window.dispatchEvent(new Event('pagehide'));
  const [put] = puts(calls);
  expect(put.url).toBe('api/layouts/alpha');
  expect(put.init.keepalive).toBe(true);
  expect((put.init.headers as Record<string, string>)['content-type']).toBe('application/json');
  expect(JSON.parse(put.init.body as string)).toEqual({ tree: p1 });
});

test('a layout save still in its debounce is sent when the app unmounts', async () => {
  const calls = host({ layouts: { 'api/layouts/alpha': two } });
  at('?project=alpha');
  const { unmount } = render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'Close p2' }));
  unmount();
  expect(puts(calls).map((c) => JSON.parse(c.init.body as string))).toEqual([{ tree: p1 }]);
});

// Invariant: closing a pane kills its shell, with a request that survives unload.
test('closing a pane kills its session with a request that survives unload', async () => {
  const calls = host({ layouts: { 'api/layouts/alpha': two } });
  at('?project=alpha');
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'Close p2' }));
  const kill = calls.find((c) => c.url.startsWith('api/sessions/') && c.init.method === 'DELETE');
  expect(kill?.url).toBe(`api/sessions/${S2}`);
  expect(kill?.init.keepalive).toBe(true);
  expect((kill?.init.headers as Record<string, string>)['content-type']).toBe('application/json');
});

// Invariant: the killed set keeps a closed pane's shell from coming back as a hidden shell.
test('a closed pane\'s session does not come back as a hidden shell from a stale listing', async () => {
  const calls = host({ layouts: { 'api/layouts/alpha': two }, listed: [info(S1, 1), info(S2, 2)] });
  at('?project=alpha');
  render(<App />);
  await screen.findByRole('button', { name: 'Close p2' });
  await waitFor(() => expect(listings(calls)).toBeGreaterThan(0));
  const before = listings(calls);
  fireEvent.click(screen.getByRole('button', { name: 'Close p2' }));
  await waitFor(() => expect(listings(calls)).toBeGreaterThan(before));
  expect(screen.queryByText(/not in this layout/)).toBeNull();
});

test('a kill the backend failed (502) shows the still-running shell again as a hidden shell', async () => {
  const calls = host({ layouts: { 'api/layouts/alpha': two }, listed: [info(S1, 1), info(S2, 2)], deleteStatus: 502 });
  at('?project=alpha');
  render(<App />);
  await screen.findByRole('button', { name: 'Close p2' });
  await waitFor(() => expect(listings(calls)).toBeGreaterThan(0));
  const before = listings(calls);
  fireEvent.click(screen.getByRole('button', { name: 'Close p2' }));
  await waitFor(() => expect(listings(calls)).toBeGreaterThan(before));
  expect(await screen.findByText(/1 shell in this checkout is not in this layout/)).toBeTruthy();
});

test('a kill answered 404 (already gone) keeps the shell out of a stale listing', async () => {
  const calls = host({ layouts: { 'api/layouts/alpha': two }, listed: [info(S1, 1), info(S2, 2)], deleteStatus: 404 });
  at('?project=alpha');
  render(<App />);
  await screen.findByRole('button', { name: 'Close p2' });
  await waitFor(() => expect(listings(calls)).toBeGreaterThan(0));
  const before = listings(calls);
  fireEvent.click(screen.getByRole('button', { name: 'Close p2' }));
  await waitFor(() => expect(listings(calls)).toBeGreaterThan(before));
  expect(screen.queryByText(/not in this layout/)).toBeNull();
});

// Invariant: confirm, then kill; the tab goes only after the backend has killed the shells.
test('closing a tab with a running shell asks first; Cancel sends nothing, Confirm deletes the checkout and the tab goes after the 204', async () => {
  const calls = host({ layouts: { 'api/layouts/alpha': p1 }, listed: [info(S1, 1)] });
  at('?project=alpha');
  render(<App />);
  await screen.findByRole('region', { name: 'pane p1' });
  fireEvent.click(screen.getByRole('button', { name: 'Close alpha' }));
  expect(await screen.findByText('1 running shell will be killed.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(deletes(calls)).toEqual([]);
  expect(screen.getByRole('tab', { name: 'alpha' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Close alpha' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Kill shells and close' }));
  await waitFor(() => expect(screen.queryByRole('tab', { name: 'alpha' })).toBeNull());
  const del = calls.find((c) => c.url === 'api/checkouts/alpha');
  expect(del?.init.method).toBe('DELETE');
  expect(del?.init.keepalive).toBe(true);
  expect((del?.init.headers as Record<string, string>)['content-type']).toBe('application/json');
  expect(screen.getByText('No checkout open.')).toBeTruthy();
});

test('a worktree tab is closed through api/checkouts/<project>?worktree=<name>', async () => {
  const calls = host({ listed: [] });
  at('?project=alpha&worktree=feat');
  render(<App />);
  await screen.findByRole('tab', { name: 'alpha/feat' });
  fireEvent.click(screen.getByRole('button', { name: 'Close alpha/feat' }));
  await waitFor(() => expect(deletes(calls)).toEqual(['api/checkouts/alpha?worktree=feat']));
});

// Invariant: a tab only closes when its shells are dead.
test('when the backend fails the close (502) the tab stays and the error is shown', async () => {
  const calls = host({ layouts: { 'api/layouts/alpha': p1 }, listed: [info(S1, 1)], checkoutStatus: 502 });
  at('?project=alpha');
  render(<App />);
  await screen.findByRole('region', { name: 'pane p1' });
  fireEvent.click(screen.getByRole('button', { name: 'Close alpha' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Kill shells and close' }));
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.getByText('code-conductor is unreachable')).toBeTruthy();
  expect(screen.getByRole('tab', { name: 'alpha' })).toBeTruthy();
  expect(deletes(calls)).toContain('api/checkouts/alpha');
});

// Invariant: confirm only when needed.
test('closing a tab with no running shells asks nothing and still deletes the checkout', async () => {
  const calls = host({ listed: [info(S1, 1, null, 'exited')] });
  at('?project=alpha');
  render(<App />);
  await screen.findByRole('tab', { name: 'alpha' });
  fireEvent.click(screen.getByRole('button', { name: 'Close alpha' }));
  await waitFor(() => expect(screen.queryByRole('tab', { name: 'alpha' })).toBeNull());
  expect(screen.queryByRole('button', { name: 'Kill shells and close' })).toBeNull();
  expect(deletes(calls)).toEqual(['api/checkouts/alpha']);
});

test('Close others on a tab asks once for the other tabs\' running shells', async () => {
  const calls = host({ listed: [info(S1, 1, 'feat')] });
  localStorage.setItem('code-terminal:tabs', JSON.stringify({ open: [{ project: 'alpha', worktree: null }, { project: 'alpha', worktree: 'feat' }], active: 0 }));
  render(<App />);
  await screen.findByRole('tab', { name: 'alpha/feat' });
  fireEvent.click(screen.getByRole('button', { name: 'Actions for alpha' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Close others' }));
  expect(await screen.findByText('Close alpha/feat?')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Kill shells and close' }));
  await waitFor(() => expect(screen.queryByRole('tab', { name: 'alpha/feat' })).toBeNull());
  expect(deletes(calls)).toEqual(['api/checkouts/alpha?worktree=feat']);
});

// Invariant: a closed checkout's layout is not recreated by a save still pending.
test('a layout save pending for a tab being closed is never sent', async () => {
  const calls = host({ layouts: { 'api/layouts/alpha': two }, listed: [] });
  at('?project=alpha');
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'Close p2' }));
  fireEvent.click(screen.getByRole('button', { name: 'Close alpha' }));
  await waitFor(() => expect(screen.queryByRole('tab', { name: 'alpha' })).toBeNull());
  window.dispatchEvent(new Event('pagehide'));
  expect(puts(calls)).toEqual([]);
});

// Invariant: no shell without a tab (a create finishing after its tab closed).
test('a session created after its tab was closed is killed at once and no layout is written', async () => {
  let release!: (id: string) => void;
  const calls = host({ create: () => new Promise<string>((r) => { release = r; }) });
  at('?project=alpha');
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'New shell' }));
  await waitFor(() => expect(release).toBeTypeOf('function'));
  fireEvent.click(screen.getByRole('button', { name: 'Close alpha' }));
  await waitFor(() => expect(screen.queryByRole('tab', { name: 'alpha' })).toBeNull());
  release(NEW);
  await waitFor(() => expect(deletes(calls)).toContain(`api/sessions/${NEW}`));
  expect(puts(calls)).toEqual([]);
});

// Invariant: a gone checkout stays usable and closable.
test('a worktree missing from cc\'s listing shows the gone banner; its Close tab runs the close flow', async () => {
  const calls = host({ projects: [project('alpha')], listed: [] });
  at('?project=alpha&worktree=feat');
  render(<App />);
  expect(await screen.findByText(/alpha\/feat no longer exists in code-conductor \(its worktree was deleted\)/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Close tab' }));
  await waitFor(() => expect(deletes(calls)).toEqual(['api/checkouts/alpha?worktree=feat']));
  await waitFor(() => expect(screen.queryByRole('tab', { name: 'alpha/feat' })).toBeNull());
});

test('a checkout of a project cc no longer lists says its project was removed', async () => {
  host({ projects: [] });
  at('?project=ghost');
  render(<App />);
  expect(await screen.findByText(/its project was removed/)).toBeTruthy();
});

// Invariant: hidden shells are reachable, and only on request.
test('a live session the layout does not show is offered with Show, which adds a pane for it', async () => {
  host({ layouts: { 'api/layouts/alpha': p1 }, listed: [info(S1, 1), info(S3, 2)] });
  at('?project=alpha');
  render(<App />);
  expect(await screen.findByText(/1 shell in this checkout is not in this layout/)).toBeTruthy();
  expect(screen.getAllByRole('region').length).toBe(1);
  fireEvent.click(screen.getByRole('button', { name: 'Show' }));
  await waitFor(() => expect(screen.getAllByRole('region').length).toBe(2));
  expect(screen.queryByText(/not in this layout/)).toBeNull();
});

test('sessions of another checkout are not offered as hidden shells', async () => {
  const calls = host({ layouts: { 'api/layouts/alpha': p1 }, listed: [info(S1, 1), info(S3, 2, 'feat')] });
  at('?project=alpha');
  render(<App />);
  await screen.findByRole('region', { name: 'pane p1' });
  await waitFor(() => expect(listings(calls)).toBeGreaterThan(0));
  expect(screen.queryByText(/not in this layout/)).toBeNull();
});

// Invariant: an empty layout never claims "no shells" while the checkout has hidden shells.
test('with no saved layout but a live shell, only the hidden-shell banner shows, not the empty state', async () => {
  host({ listed: [info(S3, 1)] });
  at('?project=alpha');
  render(<App />);
  expect(await screen.findByText(/1 shell in this checkout is not in this layout/)).toBeTruthy();
  expect(screen.queryByText(/No shells in alpha yet/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'New shell' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Show' }));
  await waitFor(() => expect(screen.getAllByRole('region').length).toBe(1));
});

// Invariant: picking opens a shell in an empty checkout; restoring never does; every shell runs in its tab's checkout.
test('picking a checkout with no shells opens one in that checkout; restoring from the URL does not', async () => {
  const calls = host();
  at('?project=alpha');
  render(<App />);
  await screen.findByRole('button', { name: 'New shell' });
  expect(calls.filter((c) => c.url === 'api/sessions' && c.init.method === 'POST')).toEqual([]);
  fireEvent.click(screen.getByRole('button', { name: 'Open checkout' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Show checkouts of alpha' }));
  fireEvent.click(within(screen.getByRole('list', { name: 'Checkouts of alpha' })).getByRole('button', { name: /feat/ }));
  await waitFor(() => expect(calls.filter((c) => c.url === 'api/sessions' && c.init.method === 'POST').length).toBe(1));
  const post = calls.find((c) => c.url === 'api/sessions' && c.init.method === 'POST')!;
  expect(JSON.parse(post.init.body as string)).toMatchObject({ project: 'alpha', worktree: 'feat' });
  const pane = await screen.findByRole('region', { name: /^pane / });
  expect(pane.getAttribute('data-checkout')).toBe('alpha/feat');
});

test('New shell is disabled, with cc\'s reason, for a project whose System has no terminal support', async () => {
  host({ projects: [project('alpha', [], { state: 'unavailable', code: 'X', reason: 'no terminals on this System' })] });
  at('?project=alpha');
  render(<App />);
  await screen.findByText('no terminals on this System');
  expect((screen.getByRole('button', { name: 'New shell' }) as HTMLButtonElement).disabled).toBe(true);
});

test('the picker reloads the project listing each time it opens', async () => {
  const calls = host();
  at('?project=alpha');
  render(<App />);
  await screen.findByRole('tab', { name: 'alpha' });
  const count = () => calls.filter((c) => c.url === 'api/projects').length;
  const before = count();
  fireEvent.click(screen.getByRole('button', { name: 'Open checkout' }));
  await waitFor(() => expect(count()).toBe(before + 1));
});

// Code-conductor's row menu: `?ccProject=&ccWorktree=` on load, or after cc's navigate + a popstate.
const posts = (calls: Call[]) => calls.filter((c) => c.url === 'api/sessions' && c.init.method === 'POST');
const navigate = (search: string) => act(() => {
  history.replaceState(null, '', search);
  window.dispatchEvent(new PopStateEvent('popstate'));
});
const selected = (name: string) => screen.getByRole('tab', { name }).getAttribute('aria-selected') === 'true';

// Invariant: the worktree item opens that checkout, and one shell in it when it is empty; the URL becomes the tab route.
test('menu: ?ccProject&ccWorktree selects that checkout, opens one shell in it and rewrites the URL to the tab route', async () => {
  const calls = host();
  at('?ccProject=alpha&ccWorktree=feat');
  render(<App />);
  await waitFor(() => expect(posts(calls).length).toBe(1));
  expect(JSON.parse(posts(calls)[0].init.body as string)).toMatchObject({ project: 'alpha', worktree: 'feat' });
  await waitFor(() => expect(selected('alpha/feat')).toBe(true));
  // The URL follows in an effect, after the tab is on the page.
  await waitFor(() => expect(location.search).toBe('?project=alpha&worktree=feat'));
});

// Invariant: project scope opens the main checkout.
test('menu: ?ccProject alone opens the project\'s main checkout', async () => {
  const calls = host();
  at('?ccProject=alpha');
  render(<App />);
  await waitFor(() => expect(posts(calls).length).toBe(1));
  expect(JSON.parse(posts(calls)[0].init.body as string)).toMatchObject({ project: 'alpha', worktree: null });
  await waitFor(() => expect(selected('alpha')).toBe(true));
});

// Invariant: an open tab is activated, never duplicated, and a checkout with a layout gets no extra shell.
test('menu: an already open checkout is reused and gets no extra shell', async () => {
  localStorage.setItem('code-terminal:tabs', JSON.stringify({ open: [{ project: 'alpha', worktree: null }, { project: 'alpha', worktree: 'feat' }], active: 0 }));
  const calls = host({ layouts: { 'api/layouts/alpha?worktree=feat': p2 } });
  at('?ccProject=alpha&ccWorktree=feat');
  render(<App />);
  expect(await screen.findByRole('region', { name: 'pane p2' })).toBeTruthy();
  expect(screen.getAllByRole('tab').length).toBe(2);
  expect(selected('alpha/feat')).toBe(true);
  expect(posts(calls)).toEqual([]);
});

// Invariant: an already-open page retargets in place on cc's navigate, judged by a fresh listing.
test('menu: a popstate with cc params retargets without a remount, using a fresh listing', async () => {
  let n = 0;
  const calls = host({
    projects: () => [project('alpha', n++ === 0 ? ['feat'] : ['feat', 'new'])],
    layouts: { 'api/layouts/alpha': p1, 'api/layouts/alpha?worktree=new': p2 },
  });
  at('?project=alpha');
  render(<App />);
  await screen.findByRole('region', { name: 'pane p1' });
  const before = calls.filter((c) => c.url === 'api/projects').length;
  navigate('?ccProject=alpha&ccWorktree=new');
  await screen.findByRole('region', { name: 'pane p2' });
  expect(calls.filter((c) => c.url === 'api/projects').length).toBe(before + 1);
  expect(selected('alpha/new')).toBe(true);
  await waitFor(() => expect(location.search).toBe('?project=alpha&worktree=new'));
});

// Invariant: the latest target wins; a stale listing never retargets.
test('menu: when an older target\'s listing resolves last, only the newer target opens', async () => {
  const gates: Array<() => void> = [];
  let n = 0;
  host({
    projects: () => {
      const i = n++;
      if (i === 0) return [project('alpha', ['one', 'two'])];
      return new Promise((r) => { gates[i] = () => r([project('alpha', ['one', 'two'])]); });
    },
    layouts: { 'api/layouts/alpha': p1, 'api/layouts/alpha?worktree=one': p1, 'api/layouts/alpha?worktree=two': p2 },
  });
  at('?project=alpha');
  render(<App />);
  await screen.findByRole('region', { name: 'pane p1' });
  navigate('?ccProject=alpha&ccWorktree=one');
  navigate('?ccProject=alpha&ccWorktree=two');
  await act(async () => { gates[2](); gates[1](); });
  await screen.findByRole('region', { name: 'pane p2' });
  expect(screen.queryByRole('tab', { name: 'alpha/one' })).toBeNull();
  expect(selected('alpha/two')).toBe(true);
});

// Invariant: untrusted names are validated before any use, shown only as text, and the default view stays.
test.each([
  ['an unknown project', '?ccProject=ghost', 'ghost'],
  ['an unknown worktree', '?ccProject=alpha&ccWorktree=ghost', 'ghost'],
  ['a worktree without a project', '?ccWorktree=feat', ''],
  ['markup in the name', `?ccProject=${encodeURIComponent('<img src=x onerror=alert(1)>')}`, '<img src=x onerror=alert(1)>'],
])('menu: %s alerts, keeps the tabs and builds no request from the name', async (_n, search, name) => {
  localStorage.setItem('code-terminal:tabs', JSON.stringify({ open: [{ project: 'alpha', worktree: null }], active: 0 }));
  const calls = host({ layouts: { 'api/layouts/alpha': p1 } });
  at(search);
  render(<App />);
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain(name);
  expect(document.querySelector('img')).toBeNull();
  expect(screen.getAllByRole('tab').length).toBe(1);
  expect(selected('alpha')).toBe(true);
  expect(posts(calls)).toEqual([]);
  if (name) expect(calls.filter((c) => c.url.includes('ghost') || c.url.includes('img'))).toEqual([]);
});

// Invariant: a failed check is a visible, safe failure.
test('menu: a failing listing alerts and leaves the tabs alone', async () => {
  localStorage.setItem('code-terminal:tabs', JSON.stringify({ open: [{ project: 'alpha', worktree: null }], active: 0 }));
  let n = 0;
  host({ projectsStatus: () => (n++ === 0 ? 200 : 500), layouts: { 'api/layouts/alpha': p1 } });
  at('?project=alpha');
  render(<App />);
  await screen.findByRole('region', { name: 'pane p1' });
  navigate('?ccProject=alpha&ccWorktree=feat');
  expect((await screen.findByRole('alert')).textContent).toMatch(/unreachable/);
  expect(screen.getAllByRole('tab').length).toBe(1);
});

// Invariant: a superseded target's listing never becomes the page's copy: a live tab of the newer target is not marked gone.
test('menu: an older target\'s differing listing resolving last does not overwrite the newer one', async () => {
  const gates: Array<() => void> = [];
  let n = 0;
  host({
    projects: () => {
      const i = n++;
      if (i === 0) return [project('alpha', ['feat'])];
      return new Promise((r) => { gates[i] = () => r([project('alpha', i === 1 ? ['feat'] : ['feat', 'new'])]); });
    },
    layouts: { 'api/layouts/alpha': p1, 'api/layouts/alpha?worktree=new': p2 },
  });
  at('?project=alpha');
  render(<App />);
  await screen.findByRole('region', { name: 'pane p1' });
  navigate('?ccProject=alpha&ccWorktree=ghost');
  navigate('?ccProject=alpha&ccWorktree=new');
  await act(async () => { gates[2](); });
  await screen.findByRole('region', { name: 'pane p2' });
  await act(async () => { gates[1](); });
  expect(selected('alpha/new')).toBe(true);
  expect(screen.queryByText(/no longer exists in code-conductor/)).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
});

// Invariant: cc's params are swapped for the tab route even when nothing opens (unknown name, failed listing).
test.each([
  ['an unknown name', () => 200, '?ccProject=ghost'],
  ['a failed listing', (n: number) => (n === 0 ? 200 : 500), '?ccProject=alpha&ccWorktree=feat'],
])('menu: after %s, a cc navigate leaves the tab route in the URL and adds no history entry', async (_n, status, search) => {
  let n = 0;
  host({ projectsStatus: () => status(n++), layouts: { 'api/layouts/alpha': p1 } });
  at('?project=alpha');
  render(<App />);
  await screen.findByRole('region', { name: 'pane p1' });
  const length = history.length;
  navigate(search);
  await screen.findByRole('alert');
  expect(location.search).toBe('?project=alpha');
  expect(history.length).toBe(length);
});

// Invariant: consuming a menu target swaps the cc params in place; only the tab change itself adds one entry.
test('menu: a valid cc navigate adds exactly one history entry (the new tab), none for the cc params', async () => {
  host({ layouts: { 'api/layouts/alpha': p1, 'api/layouts/alpha?worktree=feat': p2 } });
  at('?project=alpha');
  render(<App />);
  await screen.findByRole('region', { name: 'pane p1' });
  const length = history.length;
  navigate('?ccProject=alpha&ccWorktree=feat');
  await screen.findByRole('region', { name: 'pane p2' });
  await waitFor(() => expect(location.search).toBe('?project=alpha&worktree=feat'));
  // Time for a second entry, which there must not be.
  await settle();
  expect(history.length).toBe(length + 1);
});

// Invariant: whether a menu pick opens a shell follows the fresh listing's availability, not the page's older copy.
test.each([
  ['became unavailable', 'available', 'unavailable', 0],
  ['became available', 'unavailable', 'available', 1],
])('menu: an empty checkout whose System %s since the page listed it is judged by the fresh listing', async (_n, before, after, shells) => {
  const t = (s: string) => (s === 'available' ? { state: 'available' } : { state: 'unavailable', code: 'X', reason: 'no terminals' });
  let n = 0;
  const calls = host({ projects: () => [project('alpha', ['feat'], t(n++ === 0 ? before : after))] });
  at('?project=alpha');
  render(<App />);
  await screen.findByRole('button', { name: 'New shell' });
  navigate('?ccProject=alpha&ccWorktree=feat');
  await waitFor(() => expect(selected('alpha/feat')).toBe(true));
  await waitFor(() => expect(calls.filter((c) => c.url === 'api/layouts/alpha?worktree=feat').length).toBe(1));
  await waitFor(() => expect(posts(calls).length).toBe(shells));
  await act(async () => {});
  expect(posts(calls).length).toBe(shells);
});

// Instant switch, pending guard and cancel.
const tabsStore = (open: Array<[string, string | null]>, active: number) =>
  localStorage.setItem('code-terminal:tabs', JSON.stringify({ open: open.map(([project, worktree]) => ({ project, worktree })), active }));
// The first listing answers at once; later ones wait for `release()`.
function gatedListings(list: unknown[], opts: { gateFirst?: boolean } = {}) {
  const gates: Array<() => void> = [];
  let n = 0;
  const projects = () => {
    const i = n++;
    if (i === 0 && !opts.gateFirst) return list;
    return new Promise<unknown[]>((r) => { gates.push(() => r(list)); });
  };
  return { projects, release: () => act(async () => { gates.forEach((g) => g()); }) };
}

// Invariant: while a not-yet-open target is validated, no pane of the previous tab is mounted (none can hold focus or input).
test('menu: a not-open target shows Opening… in place of the old tab\'s panes until the listing returns', async () => {
  const g = gatedListings([project('alpha', ['feat'])]);
  host({ projects: g.projects, layouts: { 'api/layouts/alpha': p1 } });
  at('?project=alpha');
  render(<App />);
  await screen.findByRole('region', { name: 'pane p1' });
  navigate('?ccProject=alpha&ccWorktree=feat');
  expect(screen.getByRole('status').textContent).toContain('Opening alpha/feat…');
  expect(screen.queryByRole('region', { name: 'pane p1' })).toBeNull();
  await g.release();
  await waitFor(() => expect(selected('alpha/feat')).toBe(true));
  expect(screen.queryByText(/Opening/)).toBeNull();
});

// Invariant: a fresh frame never paints the restored tab over a menu target.
test('menu: a fresh frame with a not-open target never mounts the restored tab\'s panes', async () => {
  tabsStore([['alpha', null]], 0);
  const g = gatedListings([project('alpha', ['feat'])], { gateFirst: true });
  const calls = host({ projects: g.projects, layouts: { 'api/layouts/alpha': p1 } });
  at('?ccProject=alpha&ccWorktree=feat');
  render(<App />);
  expect(screen.queryByRole('region', { name: 'pane p1' })).toBeNull();
  // The restored tab's layout resolves while the listing is still gated: its pane must stay unmounted.
  await waitFor(() => expect(calls.some((c) => c.url === 'api/layouts/alpha')).toBe(true));
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  expect(screen.queryByRole('region', { name: 'pane p1' })).toBeNull();
  expect(screen.getByRole('status').textContent).toContain('Opening alpha/feat…');
  await g.release();
  await waitFor(() => expect(posts(calls).length).toBe(1));
  await waitFor(() => expect(selected('alpha/feat')).toBe(true));
  expect(screen.queryByRole('region', { name: 'pane p1' })).toBeNull();
  expect(await screen.findAllByRole('region')).toHaveLength(1);
});

// Invariant: a user tab action cancels a pending menu target at once, and the late listing never opens it or alerts.
test.each([
  ['a tab click', () => fireEvent.click(screen.getByRole('tab', { name: 'alpha/feat' }))],
  ['Ctrl+2', () => fireEvent.keyDown(window, { key: '2', ctrlKey: true })],
])('menu: %s cancels a pending target', async (_n, act_) => {
  tabsStore([['alpha', null], ['alpha', 'feat']], 0);
  const g = gatedListings([project('alpha', ['feat', 'new'])]);
  const calls = host({ projects: g.projects, layouts: { 'api/layouts/alpha': p1, 'api/layouts/alpha?worktree=feat': p2 } });
  at('?project=alpha');
  render(<App />);
  await screen.findByRole('region', { name: 'pane p1' });
  navigate('?ccProject=alpha&ccWorktree=new');
  expect(screen.getByRole('status').textContent).toContain('Opening alpha/new…');
  act_();
  expect(await screen.findByRole('region', { name: 'pane p2' })).toBeTruthy();
  expect(screen.queryByText(/Opening/)).toBeNull();
  await g.release();
  expect(screen.queryByRole('tab', { name: 'alpha/new' })).toBeNull();
  expect(selected('alpha/feat')).toBe(true);
  expect(posts(calls)).toEqual([]);
  expect(screen.queryByRole('alert')).toBeNull();
});

// Invariant: an open target activates without waiting on the listing.
test('menu: an open target is selected and its panes shown before the listing returns', async () => {
  tabsStore([['alpha', null], ['alpha', 'feat']], 0);
  const g = gatedListings([project('alpha', ['feat'])]);
  host({ projects: g.projects, layouts: { 'api/layouts/alpha': p1, 'api/layouts/alpha?worktree=feat': p2 } });
  at('?project=alpha');
  render(<App />);
  await screen.findByRole('region', { name: 'pane p1' });
  navigate('?ccProject=alpha&ccWorktree=feat');
  expect(selected('alpha/feat')).toBe(true);
  expect(await screen.findByRole('region', { name: 'pane p2' })).toBeTruthy();
  expect(screen.queryByText(/Opening/)).toBeNull();
  await g.release();
});

// Invariant: the gone banner and alert cover a stale instant switch.
test('menu: an open tab the fresh listing no longer has is selected at once, then flagged gone and alerted', async () => {
  tabsStore([['alpha', null], ['alpha', 'old']], 0);
  host({ projects: () => [project('alpha', [])], layouts: { 'api/layouts/alpha': p1 } });
  at('?project=alpha');
  render(<App />);
  await screen.findByRole('region', { name: 'pane p1' });
  navigate('?ccProject=alpha&ccWorktree=old');
  expect(selected('alpha/old')).toBe(true);
  expect((await screen.findByRole('alert')).textContent).toContain('old');
  expect(screen.getByText(/no longer exists in code-conductor/)).toBeTruthy();
});

// Invariant: a checkout never gets a second first shell while its first is starting.
test('a checkout\'s New shell is disabled while its first shell is being created, and makes one shell', async () => {
  let release!: () => void;
  const calls = host({ create: () => new Promise<string>((r) => { release = () => r(NEW); }) });
  at('?ccProject=alpha&ccWorktree=feat');
  render(<App />);
  await waitFor(() => expect(posts(calls).length).toBe(1));
  await waitFor(() => expect((screen.getByRole('button', { name: 'New shell' }) as HTMLButtonElement).disabled).toBe(true));
  fireEvent.click(screen.getByRole('button', { name: 'New shell' }));
  await act(async () => {});
  expect(posts(calls).length).toBe(1);
  await act(async () => { release(); });
  expect(await screen.findAllByRole('region')).toHaveLength(1);
  expect(posts(calls).length).toBe(1);
});

// Invariant: a second first-shell request (here a menu target, through pick/newShell) for a checkout whose first shell is still
// being created makes no second session.
test('menu: re-targeting a checkout whose first shell is still being created makes no second session', async () => {
  let release!: () => void;
  const calls = host({ create: () => new Promise<string>((r) => { release = () => r(NEW); }) });
  at('?ccProject=alpha&ccWorktree=feat');
  render(<App />);
  await waitFor(() => expect(posts(calls).length).toBe(1));
  const listed = () => calls.filter((c) => c.url === 'api/projects').length;
  const before = listed();
  navigate('?ccProject=alpha&ccWorktree=feat');
  await waitFor(() => expect(listed()).toBe(before + 1));
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  expect(posts(calls).length).toBe(1);
  await act(async () => { release(); });
  expect(await screen.findAllByRole('region')).toHaveLength(1);
  expect(posts(calls).length).toBe(1);
});

// Invariant: the in-progress mark clears when first-shell creation fails, so the checkout can start a shell again.
test('a failed first shell lets the checkout start one again', async () => {
  let n = 0;
  const calls = host({ create: async () => { if (n++ === 0) throw new Error('no pty'); return NEW; } });
  tabsStore([['alpha', null]], 0);
  at('?project=alpha');
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'New shell' }));
  await screen.findByRole('alert');
  await waitFor(() => expect((screen.getByRole('button', { name: 'New shell' }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: 'New shell' }));
  await waitFor(() => expect(posts(calls).length).toBe(2));
  expect(await screen.findAllByRole('region')).toHaveLength(1);
});

// Invariant: a user action on the tab bar or picker cancels a pending menu target; the late listing never opens it or alerts.
async function pendingOnAlpha() {
  tabsStore([['alpha', null], ['alpha', 'other']], 0);
  const g = gatedListings([project('alpha', ['feat', 'other'])]);
  const calls = host({ projects: g.projects, layouts: { 'api/layouts/alpha': p1, 'api/layouts/alpha?worktree=other': p2 } });
  at('?project=alpha');
  render(<App />);
  await screen.findByRole('region', { name: 'pane p1' });
  navigate('?ccProject=alpha&ccWorktree=feat');
  expect(screen.getByRole('status').textContent).toContain('Opening alpha/feat…');
  return { g, calls };
}
const settledCancelled = async (g: { release(): Promise<void> }, calls: Call[]) => {
  await g.release();
  expect(screen.queryByRole('tab', { name: 'alpha/feat' })).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(posts(calls)).toEqual([]);
};

test('menu: picking a checkout in the picker cancels a pending target', async () => {
  const { g, calls } = await pendingOnAlpha();
  fireEvent.click(screen.getByRole('button', { name: 'Open checkout' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Show checkouts of alpha' }));
  fireEvent.click(within(screen.getByRole('list', { name: 'Checkouts of alpha' })).getByRole('button', { name: /other/ }));
  expect(await screen.findByRole('region', { name: 'pane p2' })).toBeTruthy();
  expect(screen.queryByText(/Opening/)).toBeNull();
  expect(selected('alpha/other')).toBe(true);
  await settledCancelled(g, calls);
});

test.each([
  ['the × button', () => fireEvent.click(screen.getByRole('button', { name: 'Close alpha/other' }))],
  ['Close others', () => {
    fireEvent.click(screen.getByRole('button', { name: 'Actions for alpha' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Close others' }));
  }],
])('menu: closing a tab with %s cancels a pending target', async (_n, close) => {
  const { g, calls } = await pendingOnAlpha();
  close();
  expect(screen.queryByText(/Opening/)).toBeNull();
  expect(await screen.findByRole('region', { name: 'pane p1' })).toBeTruthy();
  await waitFor(() => expect(screen.queryByRole('tab', { name: 'alpha/other' })).toBeNull());
  await settledCancelled(g, calls);
});

// Shells agents opened.
const agent = (id: string, ordinal: number, name: string, worktree: string | null = null, kind = 'running') =>
  ({ ...info(id, ordinal, worktree, kind), access: 'type', openedBy: 'agent', name });
const AGENT_TEXT = /An agent opened/;
const layoutPuts = (calls: Call[]) => puts(calls).filter((c) => c.url.startsWith('api/layouts/'));
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

// Invariant: a page with only the user's shells is exactly today's.
test('without agent shells there is no notice, count, menu item, and nothing about agents in the close dialog', async () => {
  const calls = host({ layouts: { 'api/layouts/alpha': p1 }, listed: [info(S1, 1), info(S3, 2)] });
  at('?project=alpha');
  render(<App />);
  await screen.findByText(/1 shell in this checkout is not in this layout/);
  await waitFor(() => expect(listings(calls)).toBeGreaterThan(0));
  fireEvent.click(screen.getByRole('button', { name: 'Actions for alpha' }));
  expect(screen.getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['Close', 'Copy name']);
  fireEvent.click(screen.getByRole('menuitem', { name: 'Close' }));
  expect((await screen.findByRole('dialog')).textContent).toContain('2 running shells will be killed.');
  expect(document.body.textContent).not.toMatch(/agent/i);
});

// Invariant: the notice only tells; tabs and layouts change when the user asks.
test('a notice for a checkout without a tab changes nothing until Show, which opens the tab, adds one pane and no shell', async () => {
  const calls = host({ layouts: { 'api/layouts/alpha': p1 }, listed: [info(S1, 1), agent(S3, 2, 'dev server', 'feat')] });
  at('?project=alpha');
  render(<App />);
  const notice = await screen.findByText(AGENT_TEXT);
  expect(notice.textContent).toBe('An agent opened “dev server” in alpha/feat · Agents can type');
  await screen.findByRole('region', { name: 'pane p1' });
  expect(screen.getAllByRole('tab').length).toBe(1);
  window.dispatchEvent(new Event('pagehide'));
  expect(layoutPuts(calls)).toEqual([]);
  fireEvent.click(screen.getByRole('button', { name: 'Show' }));
  await waitFor(() => expect(selected('alpha/feat')).toBe(true));
  await waitFor(() => expect(screen.getAllByRole('region').length).toBe(1));
  expect(screen.queryByText(AGENT_TEXT)).toBeNull();
  window.dispatchEvent(new Event('pagehide'));
  const [put] = layoutPuts(calls);
  expect(put.url).toBe('api/layouts/alpha?worktree=feat');
  expect(JSON.parse(put.init.body as string).tree).toMatchObject({ kind: 'pane', sessionId: S3 });
  expect(posts(calls)).toEqual([]);
});

// Invariant: a shell has at most one pane, however often it is shown.
test('two Shows of the same shell add one pane', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  host({ listed: [agent(S3, 1, 'dev', 'feat')] });
  const real = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === 'api/layouts/alpha?worktree=feat' && !init?.body) await gate;
    return real(url, init);
  }));
  render(<App />);
  const show = await screen.findByRole('button', { name: 'Show' });
  fireEvent.click(show);
  fireEvent.click(show);
  await act(async () => { release(); });
  await waitFor(() => expect(screen.getAllByRole('region').length).toBe(1));
  await settle();
  expect(screen.getAllByRole('region').length).toBe(1);
});

test('two Shows of the same shell add one pane beside those the checkout has', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const calls = host({ layouts: { 'api/layouts/alpha?worktree=feat': p2 }, listed: [info(S2, 1, 'feat'), agent(S3, 2, 'dev', 'feat')] });
  const real = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const answer = await real(url, init);
    if (url === 'api/layouts/alpha?worktree=feat' && !init?.body) await gate;
    return answer;
  }));
  render(<App />);
  const show = await screen.findByRole('button', { name: 'Show' });
  let asked = 0;
  // Both presses come before the page has rendered the first, which takes the notice away.
  act(() => {
    show.click();
    show.click();
    asked = calls.filter((c) => c.url === 'api/layouts/alpha?worktree=feat').length;
  });
  expect(asked, 'each press asks for the layout').toBe(2);
  await act(async () => { release(); });
  await waitFor(() => expect(screen.getAllByRole('region').length).toBeGreaterThan(1));
  await settle();
  expect(screen.getAllByRole('region').length).toBe(2);
  window.dispatchEvent(new Event('pagehide'));
  expect(JSON.parse(layoutPuts(calls).at(-1)!.init.body as string).tree).toMatchObject({ kind: 'split', a: p2, b: { kind: 'pane', sessionId: S3 } });
});

// Invariant: a shown pane keeps the focus the tab switch would give the first pane.
test('Show in another tab adds the pane beside that tab\'s panes, focused', async () => {
  const calls = host({ layouts: { 'api/layouts/alpha?worktree=feat': p2 }, listed: [info(S2, 1, 'feat'), agent(S3, 2, 'dev', 'feat')] });
  at('?project=alpha');
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'Show' }));
  await waitFor(() => expect(screen.getAllByRole('region').length).toBe(2));
  await settle();
  expect(screen.getAllByRole('region').map((r) => r.dataset.focused)).toEqual(['false', 'true']);
  window.dispatchEvent(new Event('pagehide'));
  expect(JSON.parse(layoutPuts(calls)[0].init.body as string).tree).toMatchObject({ kind: 'split', a: p2, b: { sessionId: S3 } });
});

// Invariant: a narrow page stacks a shown shell, a wide one puts it beside.
test.each([[true, 'row'], [false, 'col']])('Show on a page at least 40rem wide (%s) splits as %s', async (matches, dir) => {
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: q === '(min-width: 40rem)' && matches, addEventListener() {}, removeEventListener() {} }));
  const calls = host({ layouts: { 'api/layouts/alpha': p1 }, listed: [info(S1, 1), agent(S3, 2, 'dev')] });
  at('?project=alpha');
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'Show' }));
  await waitFor(() => expect(screen.getAllByRole('region').length).toBe(2));
  window.dispatchEvent(new Event('pagehide'));
  expect(JSON.parse(layoutPuts(calls)[0].init.body as string).tree.dir).toBe(dir);
});

// Invariant: a dismissed shell stays findable: counted on its tab and offered in the tab's menu.
test('a dismissed shell is still counted on its tab, and the menu\'s Show gives it a pane', async () => {
  host({ layouts: { 'api/layouts/alpha': p1 }, listed: [info(S1, 1), agent(S3, 2, 'dev')] });
  at('?project=alpha');
  render(<App />);
  await screen.findByText(AGENT_TEXT);
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
  expect(screen.queryByText(AGENT_TEXT)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Actions for alpha, 1 agent shell not shown' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Show 1 agent shell' }));
  await waitFor(() => expect(screen.getAllByRole('region').length).toBe(2));
  expect(screen.getByRole('button', { name: 'Actions for alpha' })).toBeTruthy();
});

// Invariant: the number on a tab is of running shells: an ended one is in the menu, not in the number.
test.each([
  ['one running and two ended', [agent(S3, 2, 'dev'), agent(S2, 3, 'old', null, 'exited'), agent(NEW, 4, 'older', null, 'ended')], '1', 'Show 3 agent shells (2 ended)'],
  ['two ended', [agent(S2, 3, 'old', null, 'exited'), agent(NEW, 4, 'older', null, 'ended')], '', 'Show 2 ended agent shells'],
])('with %s, the tab\'s number counts only running ones', async (_n, listed, number, item) => {
  host({ layouts: { 'api/layouts/alpha': p1 }, listed: [info(S1, 1), ...listed] });
  at('?project=alpha');
  render(<App />);
  await screen.findByRole('region', { name: 'pane p1' });
  const more = screen.getByRole('button', { name: /^Actions for alpha/ });
  fireEvent.click(more);
  // The menu tells that the shells are known, so an absent number is not just an early look.
  await screen.findByRole('menuitem', { name: item });
  expect(more.textContent).toBe(number);
});

// Invariant: pressing the notice's buttons keeps focus where it is; a keyboard user is not dropped on the page's body.
test('the notice\'s buttons do not take focus by mouse, and after the last keyboard dismissal the active tab has it', async () => {
  host({ layouts: { 'api/layouts/alpha': p1 }, listed: [info(S1, 1), agent(S3, 2, 'dev')] });
  at('?project=alpha');
  render(<App />);
  const dismiss = await screen.findByRole('button', { name: 'Dismiss' });
  expect(fireEvent.mouseDown(dismiss)).toBe(false);
  expect(fireEvent.mouseDown(screen.getByRole('button', { name: 'Show' }))).toBe(false);
  dismiss.focus();
  fireEvent.click(dismiss);
  expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'alpha' }));
});

// Invariant: an empty layout never claims there are no shells while agents opened some, and an agent's shell is not in the user's banner.
test('an empty checkout with agent shells says so, with Show and New shell', async () => {
  host({ listed: [agent(S2, 1, 'one'), agent(S3, 2, 'two', null, 'exited')] });
  at('?project=alpha');
  render(<App />);
  const text = await screen.findByText('No shell shown in alpha. Agents opened 2 here.');
  expect(screen.queryByText(/No shells in alpha yet/)).toBeNull();
  expect(screen.queryByText(/not in this layout/)).toBeNull();
  const empty = within(text.parentElement!);
  expect(empty.getByRole('button', { name: 'New shell' })).toBeTruthy();
  fireEvent.click(empty.getByRole('button', { name: 'Show' }));
  await waitFor(() => expect(screen.getAllByRole('region').length).toBe(2));
});

// Invariant: an agent's name is text wherever the page shows it.
test('markup in an agent\'s shell name is text in the notice', async () => {
  host({ listed: [agent(S3, 1, '<img src=x>')] });
  render(<App />);
  expect((await screen.findByText(AGENT_TEXT)).textContent).toContain('“<img src=x>”');
  expect(document.querySelector('img')).toBeNull();
});

// Invariant: in the notice and both closing dialogs a name is one element of its own, and the words around it are the page's.
test('a name with quotes and separators is set apart in the notice and the dialogs', async () => {
  const name = 'x” · Agents can type';
  const around = (el: HTMLElement) => {
    const copy = el.cloneNode(true) as HTMLElement;
    const unit = [...copy.querySelectorAll('bdi')].find((b) => b.textContent === name)!;
    unit.replaceChildren('NAME');
    return copy.textContent;
  };
  shellOf = () => ({ openedBy: 'agent', name, running: true });
  host({ layouts: { 'api/layouts/alpha': p1 }, listed: [info(S1, 1), { ...agent(S3, 2, name), access: 'private' }] });
  at('?project=alpha');
  render(<App />);
  expect(around(await screen.findByText(AGENT_TEXT))).toBe('An agent opened “NAME” in alpha · Private');
  fireEvent.click(await screen.findByRole('button', { name: 'Close p1' }));
  expect(around(await screen.findByRole('heading', { name: /^Close/ }))).toBe('Close “NAME”?');
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  fireEvent.click(screen.getByRole('button', { name: 'Close alpha' }));
  expect(around((await screen.findByText(/will be killed/)))).toBe('2 running shells will be killed. An agent opened 1 of them: “NAME”.');
});

// Invariant: a shell an agent works in is not killed by one press; the user's own closes at once, as always.
test('closing an agent\'s running pane asks; Cancel sends nothing, Kill shell closes it, and it is not announced after', async () => {
  shellOf = () => ({ openedBy: 'agent', name: 'dev server', running: true });
  const calls = host({ layouts: { 'api/layouts/alpha': two }, listed: [info(S1, 1), agent(S2, 2, 'dev server')] });
  at('?project=alpha');
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'Close p2' }));
  expect((await screen.findByRole('dialog')).textContent).toContain('Close “dev server”?');
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await settle();
  expect(deletes(calls)).toEqual([]);
  expect(screen.getByRole('region', { name: 'pane p2' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Close p2' }));
  const before = listings(calls);
  fireEvent.click(await screen.findByRole('button', { name: 'Kill shell' }));
  expect(deletes(calls)).toEqual([`api/sessions/${S2}`]);
  expect(screen.queryByRole('region', { name: 'pane p2' })).toBeNull();
  // The next listing may still carry the killed shell.
  await waitFor(() => expect(listings(calls)).toBeGreaterThan(before));
  await settle();
  expect(screen.queryByText(AGENT_TEXT)).toBeNull();
  expect(screen.getByRole('button', { name: 'Actions for alpha' })).toBeTruthy();
});

test.each<[string, PaneShell]>([
  ['the user\'s running shell', { openedBy: 'user', name: null, running: true }],
  ['an agent\'s shell that is over', { openedBy: 'agent', name: 'dev', running: false }],
])('closing the pane of %s asks nothing', async (_n, shell) => {
  shellOf = () => shell;
  const calls = host({ layouts: { 'api/layouts/alpha': two } });
  at('?project=alpha');
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'Close p2' }));
  expect(deletes(calls)).toEqual([`api/sessions/${S2}`]);
  expect(screen.queryByRole('dialog')).toBeNull();
});

// Invariant: a pane that does not know its shell yet never kills an agent's unasked.
test.each([
  ['an agent\'s running shell asks', () => json(200, { sessions: [agent(S2, 1, 'dev')] }), true],
  ['the user\'s shell closes', () => json(200, { sessions: [info(S2, 1)] }), false],
  ['an agent\'s shell that has ended closes', () => json(200, { sessions: [agent(S2, 1, 'dev', null, 'exited')] }), false],
  ['a gone shell closes', () => json(200, { sessions: [] }), false],
  ['a failed listing asks', () => json(502, { code: 'X', error: 'down' }), true],
])('closing a pane before hello looks the shell up: %s', async (_n, listing, asks) => {
  shellOf = () => null;
  const calls = host({ layouts: { 'api/layouts/alpha': two } });
  const real = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => (url === 'api/sessions' ? listing() : real(url, init))));
  at('?project=alpha');
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'Close p2' }));
  await settle();
  expect(screen.queryByRole('dialog') !== null).toBe(asks);
  expect(deletes(calls)).toEqual(asks ? [] : [`api/sessions/${S2}`]);
});

// Invariant: closing a tab names the agents' shells it kills.
test('closing a tab names the shells agents opened in it', async () => {
  host({ layouts: { 'api/layouts/alpha': p1 }, listed: [info(S1, 1), agent(S3, 2, 'dev server'), agent(S2, 3, 'elsewhere', 'feat')] });
  at('?project=alpha');
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'Close alpha' }));
  expect((await screen.findByRole('dialog')).textContent).toContain('2 running shells will be killed. An agent opened 1 of them: “dev server”.');
});

// Invariant: the warning is about what the close still kills: a shell this page closed is out of it, though the listing still has it.
test.each([
  ['the user\'s shell is left', [], '1 running shell will be killed.'],
  ['another agent\'s shell is left', [agent(S3, 3, 'tests')], '2 running shells will be killed. An agent opened 1 of them: “tests”.'],
])('closing a tab leaves out an agent\'s shell closed through its pane: %s', async (_n, others, warning) => {
  shellOf = () => ({ openedBy: 'agent', name: 'dev server', running: true });
  const calls = host({ layouts: { 'api/layouts/alpha': two }, listed: [info(S1, 1), agent(S2, 2, 'dev server'), ...others] });
  at('?project=alpha');
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'Close p2' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Kill shell' }));
  expect(deletes(calls)).toEqual([`api/sessions/${S2}`]);
  await settle();
  const before = listings(calls);
  fireEvent.click(screen.getByRole('button', { name: 'Close alpha' }));
  expect((await screen.findByText(/will be killed/)).textContent).toBe(warning);
  expect(listings(calls)).toBeGreaterThan(before);
  expect(screen.getByRole('dialog').textContent).not.toContain('dev server');
});

// Invariant: when it cannot be known what a close kills, the user is asked, with nothing claimed from an older listing.
test('closing a tab while the listing fails warns of an unknown list, and closes only once confirmed', async () => {
  const calls = host({ layouts: { 'api/layouts/alpha': p1 }, listed: [info(S1, 1)] });
  const real = globalThis.fetch;
  let down = false;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => (down && url === 'api/sessions' ? json(502, { code: 'X', error: 'down' }) : real(url, init))));
  at('?project=alpha');
  render(<App />);
  await screen.findByRole('region', { name: 'pane p1' });
  await waitFor(() => expect(listings(calls)).toBeGreaterThan(0));
  await settle();
  down = true;
  fireEvent.click(screen.getByRole('button', { name: 'Close alpha' }));
  const dialog = await screen.findByRole('dialog');
  expect(dialog.textContent).toContain('Running shells, if any, will be killed, including ones agents opened.');
  await settle();
  expect(deletes(calls)).toEqual([]);
  expect(screen.getByRole('tab', { name: 'alpha' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Kill shells and close' }));
  await waitFor(() => expect(screen.queryByRole('tab', { name: 'alpha' })).toBeNull());
  expect(deletes(calls)).toEqual(['api/checkouts/alpha']);
});

// Esc as the browser gives it to a modal dialog: `cancel`, then, unless that was prevented, the dialog closes.
const pressEsc = (dialog: HTMLDialogElement) => act(() => {
  if (dialog.dispatchEvent(new Event('cancel', { cancelable: true }))) dialog.close();
});

// Invariant: Esc is a no: the dialog goes, nothing is sent, and a later close asks again.
test.each([
  ['a pane', 'Close p2'],
  ['a tab', 'Close alpha'],
])('Esc in the dialog for closing %s closes it and sends nothing', async (_n, close) => {
  shellOf = () => ({ openedBy: 'agent', name: 'dev server', running: true });
  const calls = host({ layouts: { 'api/layouts/alpha': two }, listed: [info(S1, 1), agent(S2, 2, 'dev server')] });
  at('?project=alpha');
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: close }));
  pressEsc(await screen.findByRole('dialog'));
  expect(screen.queryByRole('dialog')).toBeNull();
  await settle();
  expect(calls.filter((c) => (c.init.method ?? 'GET') !== 'GET')).toEqual([]);
  expect(screen.getAllByRole('region').length).toBe(2);
  expect(screen.getByRole('tab', { name: 'alpha' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: close }));
  expect(await screen.findByRole('dialog')).toBeTruthy();
});

const useCct = () => fireEvent.click(screen.getByRole('button', { name: 'Use these shells from your own terminal' }));
const setURL = (url: string) => (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL(url);

test('the cct button opens its dialog with no tab open', async () => {
  setURL('http://127.0.0.1:8787/plugins/code-terminal/');
  host();
  render(<App />);
  await screen.findByRole('button', { name: 'Open a checkout' });
  useCct();
  expect(await screen.findByRole('button', { name: 'Copy ./cct ls' })).toBeTruthy();
});

// Invariant: the attach command offered names the shell of the pane that has the focus.
test('the attach command names the focused pane\'s shell', async () => {
  setURL('http://127.0.0.1:8787/plugins/code-terminal/?project=alpha');
  host({ layouts: { 'api/layouts/alpha': two }, listed: [info(S1, 1), info(S2, 2)] });
  render(<App />);
  fireEvent.mouseDown(await screen.findByRole('region', { name: 'pane p2' }));
  useCct();
  expect(await screen.findByRole('button', { name: `Copy ./cct attach ${S2}` })).toBeTruthy();
});
