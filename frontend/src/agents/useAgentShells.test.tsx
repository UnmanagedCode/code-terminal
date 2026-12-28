import { afterEach, expect, test, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import type { SessionInfo } from '../api';
import { checkoutKey, type Checkout } from '../checkout';
import type { Layout } from '../layout/tree';
import { useAgentShells } from './useAgentShells';

afterEach(() => { cleanup(); localStorage.clear(); });

const main: Checkout = { project: 'alpha', worktree: null };
const feat: Checkout = { project: 'alpha', worktree: 'feat' };
const shell = (id: string, c: Checkout = main, o: Partial<SessionInfo> = {}): SessionInfo => ({
  id, ordinal: 1, ...c, state: { kind: 'running' }, title: '', access: 'type', openedBy: 'agent', name: id, observers: [], ...o,
});
const paneOf = (sessionId: string): Layout => ({ kind: 'pane', id: `p-${sessionId}`, sessionId });

type Page = { sessions: SessionInfo[]; tabs?: Checkout[]; layouts?: Array<[Checkout, Layout | null]> };
function setup(first: Page) {
  const ensureLayout = vi.fn(async (_c: Checkout) => {});
  const options = ({ sessions, tabs = [], layouts = [] }: Page) =>
    ({ sessions, tabs, ensureLayout, layouts: Object.fromEntries(layouts.map(([c, t]) => [checkoutKey(c), t])) });
  const h = renderHook((p: Page) => useAgentShells(options(p)), { initialProps: first });
  return { ...h, ensureLayout, announced: () => h.result.current.shell?.id ?? null };
}
const ids = (rows: SessionInfo[]) => rows.map((s) => s.id);

// Invariant: an agent's shell nobody can see is announced wherever it is; the user's own never.
test('announced for a checkout with no tab and for an open tab whose layout does not show it', () => {
  expect(setup({ sessions: [shell('a')] }).announced()).toBe('a');
  expect(setup({ sessions: [shell('a')], tabs: [feat, main], layouts: [[feat, null], [main, null]] }).announced()).toBe('a');
  expect(setup({ sessions: [shell('u', main, { openedBy: 'user', name: null })] }).announced()).toBeNull();
});

// Invariant: nothing is announced that a pane may already show: the layout is asked for first.
test('for an open tab with an unknown layout, it is loaded and the shell announced only once it is known', async () => {
  const sessions = [shell('a')];
  const t = setup({ sessions, tabs: [main] });
  await act(async () => {});
  expect(t.announced()).toBeNull();
  expect(t.ensureLayout).toHaveBeenCalledWith(main);
  t.rerender({ sessions, tabs: [main], layouts: [[main, paneOf('a')]] });
  expect(t.announced()).toBeNull();
  t.rerender({ sessions, tabs: [main], layouts: [[main, null]] });
  expect(t.announced()).toBe('a');
});

test('an ended shell is not announced', () => {
  expect(setup({ sessions: [shell('a', main, { state: { kind: 'ended' } })] }).announced()).toBeNull();
});

// Invariant: one at a time, oldest first, with the number that waits.
test('the oldest is announced first; dismissing it brings the next', () => {
  const t = setup({ sessions: [shell('a'), shell('b', feat), shell('c')] });
  expect([t.announced(), t.result.current.more]).toEqual(['a', 2]);
  act(() => t.result.current.dismiss('a'));
  expect([t.announced(), t.result.current.more]).toEqual(['b', 1]);
});

// Invariant: a dismissal is remembered by the browser, and only for shells that still exist.
test('a dismissal survives a remount, and ids no longer listed are dropped with the next one', () => {
  const first = setup({ sessions: [shell('a'), shell('b')] });
  act(() => first.result.current.dismiss('a'));
  first.unmount();
  const second = setup({ sessions: [shell('a'), shell('b')] });
  expect(second.announced()).toBe('b');
  second.rerender({ sessions: [shell('b')] });
  act(() => second.result.current.dismiss('b'));
  expect(JSON.parse(localStorage.getItem('code-terminal:dismissed-agent-shells')!)).toEqual(['b']);
});

test('a malformed store counts as nothing dismissed', () => {
  localStorage.setItem('code-terminal:dismissed-agent-shells', '{"a":');
  expect(setup({ sessions: [shell('a')] }).announced()).toBe('a');
});

// Invariant: a tab's count has no history: every agent shell its known layout does not show, dismissed or not.
test('hiddenIn lists a checkout\'s unseen agent shells, running and ended apart, whether dismissed or not', () => {
  const sessions = [shell('run'), shell('over', main, { state: { kind: 'exited', code: 0, signal: null } }), shell('else', feat), shell('mine', main, { openedBy: 'user' })];
  const page = { sessions, tabs: [main, feat] };
  const t = setup({ ...page, layouts: [[main, null]] });
  const hidden = (c: Checkout) => { const { running, ended } = t.result.current.hiddenIn(c); return [ids(running), ids(ended)]; };
  expect(hidden(main)).toEqual([['run'], ['over']]);
  expect(hidden(feat)).toEqual([[], []]);
  act(() => t.result.current.dismiss('run'));
  expect(hidden(main)).toEqual([['run'], ['over']]);
  t.rerender({ ...page, layouts: [[main, paneOf('run')]] });
  expect(hidden(main)).toEqual([[], ['over']]);
});
