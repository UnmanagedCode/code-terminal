import { useLayoutEffect } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import type { ProjectInfo } from '../api';
import type { Checkout } from '../checkout';
import { useMenuTarget } from './useMenuTarget';

const project = (name: string, worktrees: string[] = []): ProjectInfo => ({
  name, path: `/p/${name}`, system: 'local', remoteId: null, workspace: null, terminal: { state: 'available' },
  worktrees: worktrees.map((w) => ({ name: w, path: `/w/${w}`, branch: null })),
}) as ProjectInfo;
const listing = [project('alpha', ['feat', 'other'])];
const feat: Checkout = { project: 'alpha', worktree: 'feat' };
const other: Checkout = { project: 'alpha', worktree: 'other' };

afterEach(() => { cleanup(); history.replaceState(null, '', '/'); });

const navigate = (search: string) => act(() => {
  history.replaceState(null, '', search);
  window.dispatchEvent(new PopStateEvent('popstate'));
});

type Deferred = { resolve(l: ProjectInfo[]): void; reject(e: Error): void };

function setup(o: { open?: Checkout[]; active?: Checkout | null; cancelBeforeMount?: boolean } = {}) {
  const deferred: Deferred[] = [];
  const renders: Array<Checkout | null> = [];
  let cancel = () => {};
  const open = o.open ?? [];
  const opts = {
    active: vi.fn(() => o.active ?? null),
    activateOpen: vi.fn((c: Checkout) => open.some((t) => t.project === c.project && t.worktree === c.worktree)),
    refresh: vi.fn(() => new Promise<ProjectInfo[]>((resolve, reject) => { deferred.push({ resolve, reject }); })),
    commit: vi.fn(),
    open: vi.fn(),
    report: vi.fn(),
  };
  function Probe() {
    const s = useMenuTarget(opts);
    renders.push(s.pending);
    cancel = s.cancel;
    // A layout effect runs before the hook's own mount effect consumes the first-render target.
    useLayoutEffect(() => { if (o.cancelBeforeMount) s.cancel(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
    return null;
  }
  return {
    opts, renders, deferred,
    mount: () => render(<Probe />),
    cancel: () => act(() => cancel()),
    resolve: (i: number, l = listing) => act(async () => { deferred[i].resolve(l); }),
    reject: (i: number) => act(async () => { deferred[i].reject(new Error('down')); }),
    pending: () => renders.at(-1),
  };
}

// Invariant: an already-open target shows without waiting for the listing, which still validates and commits.
test('an open target activates before the listing returns, then the listing commits and opens it', async () => {
  const t = setup({ open: [feat], active: feat });
  t.mount();
  navigate('?ccProject=alpha&ccWorktree=feat');
  expect(t.opts.activateOpen).toHaveBeenCalledWith(feat);
  expect(t.opts.open).not.toHaveBeenCalled();
  expect(t.renders.every((p) => p === null)).toBe(true);
  await t.resolve(0);
  expect(t.opts.commit).toHaveBeenCalledWith(listing);
  expect(t.opts.open).toHaveBeenCalledWith(feat, listing);
  expect(t.renders.every((p) => p === null)).toBe(true);
});

// Invariant: a late listing never pulls the user back from a tab they moved to.
test('an open target the user has left is committed but not opened', async () => {
  const t = setup({ open: [feat], active: other });
  t.mount();
  navigate('?ccProject=alpha&ccWorktree=feat');
  await t.resolve(0);
  expect(t.opts.commit).toHaveBeenCalledWith(listing);
  expect(t.opts.open).not.toHaveBeenCalled();
});

// Invariant: a stale instant target is reported, and its listing is committed so the gone banner can show.
test('an open target the fresh listing lacks is reported and the listing committed', async () => {
  const gone: Checkout = { project: 'alpha', worktree: 'old' };
  const t = setup({ open: [gone], active: gone });
  t.mount();
  navigate('?ccProject=alpha&ccWorktree=old');
  await t.resolve(0);
  expect(t.opts.commit).toHaveBeenCalledWith(listing);
  expect(t.opts.report).toHaveBeenCalledWith(expect.stringContaining('old'));
  expect(t.opts.open).not.toHaveBeenCalled();
});

// Invariant: a target that is not yet open is pending exactly until the switch happens.
test('a not-open target is pending until the listing opens it', async () => {
  const t = setup();
  t.mount();
  navigate('?ccProject=alpha&ccWorktree=feat');
  expect(t.pending()).toEqual(feat);
  expect(t.opts.open).not.toHaveBeenCalled();
  await t.resolve(0);
  expect(t.opts.open).toHaveBeenCalledWith(feat, listing);
  expect(t.pending()).toBeNull();
});

// Invariant: pending never outlives a failed target.
test.each([
  ['the listing fails', (t: ReturnType<typeof setup>) => t.reject(0), '?ccProject=alpha&ccWorktree=feat'],
  ['the name is unknown', (t: ReturnType<typeof setup>) => t.resolve(0), '?ccProject=ghost'],
])('pending clears and the failure is reported when %s', async (_n, settle, search) => {
  const t = setup();
  t.mount();
  navigate(search);
  expect(t.pending()).not.toBeNull();
  await settle(t);
  expect(t.opts.report).toHaveBeenCalledTimes(1);
  expect(t.pending()).toBeNull();
  expect(t.opts.open).not.toHaveBeenCalled();
});

// Invariant: a cancelled target never opens or reports, but its listing still becomes the page's copy.
test('cancel() clears pending at once; the late listing is committed but neither opens nor reports', async () => {
  const t = setup();
  t.mount();
  navigate('?ccProject=alpha&ccWorktree=feat');
  t.cancel();
  expect(t.pending()).toBeNull();
  await t.resolve(0);
  expect(t.opts.commit).toHaveBeenCalledWith(listing);
  expect(t.opts.open).not.toHaveBeenCalled();
  expect(t.opts.report).not.toHaveBeenCalled();
});

// Invariant: a cancelled target's failure is silent.
test('cancel() then a failing listing reports nothing', async () => {
  const t = setup();
  t.mount();
  navigate('?ccProject=alpha&ccWorktree=feat');
  t.cancel();
  await t.reject(0);
  expect(t.opts.report).not.toHaveBeenCalled();
});

// Invariant: cancelling does not disable later menu targets.
test('a new target after cancel() is pending and opens', async () => {
  const t = setup();
  t.mount();
  navigate('?ccProject=alpha&ccWorktree=feat');
  t.cancel();
  navigate('?ccProject=alpha&ccWorktree=other');
  expect(t.pending()).toEqual(other);
  await t.resolve(1);
  expect(t.opts.open).toHaveBeenCalledWith(other, listing);
  expect(t.pending()).toBeNull();
});

// Invariant: cancel only affects a pending target; it never hides an instant target's stale-target report.
test('cancel() with nothing pending leaves an instant target\'s report intact', async () => {
  const gone: Checkout = { project: 'alpha', worktree: 'old' };
  const t = setup({ open: [gone], active: gone });
  t.mount();
  navigate('?ccProject=alpha&ccWorktree=old');
  t.cancel();
  await t.resolve(0);
  expect(t.opts.report).toHaveBeenCalledTimes(1);
});

// Invariant: the first paint of a frame opened from the menu is the pending state, never the restored tab.
test('a fresh frame\'s first render is already pending', () => {
  history.replaceState(null, '', '?ccProject=alpha&ccWorktree=feat');
  const t = setup();
  t.mount();
  expect(t.renders[0]).toEqual(feat);
});

// Invariant: an open target in a fresh frame switches without waiting for the listing.
test('a fresh frame whose target is open clears pending after mount, activating it once', () => {
  history.replaceState(null, '', '?ccProject=alpha&ccWorktree=feat');
  const t = setup({ open: [feat] });
  t.mount();
  expect(t.renders[0]).toEqual(feat);
  expect(t.pending()).toBeNull();
  expect(t.opts.activateOpen).toHaveBeenCalledTimes(1);
});

// Invariant: the latest target wins, including over a pending one.
test('an open target B supersedes pending A; A\'s listing neither opens nor commits', async () => {
  const t = setup({ open: [other], active: other });
  t.mount();
  navigate('?ccProject=alpha&ccWorktree=feat');
  navigate('?ccProject=alpha&ccWorktree=other');
  expect(t.pending()).toBeNull();
  await t.resolve(0);
  expect(t.opts.commit).not.toHaveBeenCalled();
  expect(t.opts.open).not.toHaveBeenCalled();
});

// Invariant: a target with no project never hides the current tab.
test('a worktree without a project is never pending and is reported', async () => {
  history.replaceState(null, '', '?ccWorktree=feat');
  const t = setup();
  t.mount();
  expect(t.renders.every((p) => p === null)).toBe(true);
  expect(t.opts.activateOpen).not.toHaveBeenCalled();
  await t.resolve(0);
  expect(t.opts.report).toHaveBeenCalledTimes(1);
});

// Invariant: a cancel before the mount effect consumes the first-render target cancels that target: it is never
// activated (even when its tab is open and `active` would let the late open through), never opened, never reported;
// its listing is still committed.
test.each([
  ['not open', [] as Checkout[]],
  ['open', [feat]],
])('cancel() before the first consume cancels a fresh frame\'s %s target', async (_n, open) => {
  history.replaceState(null, '', '?ccProject=alpha&ccWorktree=feat');
  const t = setup({ open, active: feat, cancelBeforeMount: true });
  t.mount();
  expect(t.pending()).toBeNull();
  await t.resolve(0);
  expect(t.opts.activateOpen).not.toHaveBeenCalled();
  expect(t.opts.commit).toHaveBeenCalledWith(listing);
  expect(t.opts.open).not.toHaveBeenCalled();
  expect(t.opts.report).not.toHaveBeenCalled();
  expect(t.pending()).toBeNull();
});

// Invariant: an early cancel affects only the initial target; later menu targets proceed normally.
test('after an early cancel, a later not-open target pends and opens', async () => {
  history.replaceState(null, '', '?ccProject=alpha&ccWorktree=feat');
  const t = setup({ cancelBeforeMount: true });
  t.mount();
  navigate('?ccProject=alpha&ccWorktree=other');
  expect(t.pending()).toEqual(other);
  await t.resolve(1);
  expect(t.opts.open).toHaveBeenCalledWith(other, listing);
  expect(t.pending()).toBeNull();
});

test('after an early cancel, a later open target is activated and opened', async () => {
  history.replaceState(null, '', '?ccProject=alpha&ccWorktree=feat');
  const t = setup({ open: [other], active: other, cancelBeforeMount: true });
  t.mount();
  navigate('?ccProject=alpha&ccWorktree=other');
  expect(t.opts.activateOpen).toHaveBeenCalledWith(other);
  expect(t.pending()).toBeNull();
  await t.resolve(1);
  expect(t.opts.open).toHaveBeenCalledWith(other, listing);
});
