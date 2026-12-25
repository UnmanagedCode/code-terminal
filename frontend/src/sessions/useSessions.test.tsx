import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import type { AccessLevel } from '../../../shared/terminal.js';
import { isTimeout } from '../api';
import { moment } from '../moment';
import { useSessions } from './useSessions';

const row = (access: AccessLevel) => ({ id: 's1', ordinal: 1, project: 'alpha', worktree: null, state: { kind: 'running' }, title: '', access, openedBy: 'user', name: null });
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

// Every listing waits until the test answers it, in any order.
let listings: Array<(level: AccessLevel) => Promise<void>>;
let put: (init: RequestInit) => Promise<Response>;

beforeEach(() => {
  listings = [];
  put = async () => json(200, { access: 'read' });
  vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit = {}) => {
    if (init.method === 'PUT') return put(init);
    return new Promise<Response>((resolve) => {
      listings.push((level) => act(async () => resolve(json(200, { sessions: [row(level)] }))));
    });
  }));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const start = async () => {
  const { result } = renderHook(() => useSessions(true));
  await listings[0]('private');
  return { level: () => result.current.sessions[0].access, hook: () => result.current };
};

// Invariant: a slow poll cannot bring back an older state of the shells.
test('a listing older than the newest accepted one is ignored', async () => {
  const { level, hook } = await start();
  act(() => { void hook().refresh(); void hook().refresh(); });
  await listings[2]('type');
  expect(level()).toBe('type');
  await listings[1]('private');
  expect(level()).toBe('type');
});

// Invariant: a change settles only once the list was fetched again, and the list shows what that listing says, not what was asked for.
test('a confirmed change resolves after a fresh listing, whose level is the one listed', async () => {
  const { level, hook } = await start();
  let got: boolean | null = null;
  await act(async () => { void hook().setAccess('s1', 'read').then((l) => { got = l; }); });
  expect(got).toBeNull();
  await listings[1]('type');
  expect(got).toBe(true);
  expect(level()).toBe('type');
});

// Invariant: a confirmed change whose listing failed is told apart, and the next good listing brings the level.
test('a confirmed change whose listing fails says so, and the next good listing shows the level', async () => {
  const { level, hook } = await start();
  const real = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => (init.method === 'PUT' ? real(url, init) : json(502, { code: 'X', error: 'down' }))));
  let got: boolean | null = null;
  await act(async () => { got = await hook().setAccess('s1', 'read'); });
  expect(got).toBe(false);
  expect(level()).toBe('private');
  vi.stubGlobal('fetch', real);
  act(() => { void hook().refresh(); });
  await listings[1]('read');
  expect(level()).toBe('read');
});

// Invariant: when the list holds a listing started after the change, its own listing failing is no matter.
test('a change whose own listing fails after a newer one was accepted is not told as unlisted', async () => {
  const { level, hook } = await start();
  let failOwn!: () => void;
  const real = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn((url: string, init: RequestInit = {}) => {
    if (init.method === 'PUT') return real(url, init);
    vi.stubGlobal('fetch', real);
    return new Promise<Response>((_resolve, reject) => { failOwn = () => reject(new TypeError('Failed to fetch')); });
  }));
  let got: boolean | null = null;
  await act(async () => { void hook().setAccess('s1', 'read').then((l) => { got = l; }); });
  act(() => { void hook().refresh(); });
  await listings[1]('read');
  await act(async () => failOwn());
  expect(got).toBe(true);
  expect(level()).toBe('read');
});

// Invariant: a listing is stamped with the moment it was asked for, not the one it arrived.
test('listedAt is when the accepted listing started', async () => {
  const { hook } = await start();
  const before = moment();
  act(() => { void hook().refresh(); });
  const after = moment();
  await listings[1]('read');
  expect(hook().listedAt).toBeGreaterThan(before);
  expect(hook().listedAt).toBeLessThan(after);
});

// Invariant: a change the backend did not confirm rejects, says whether it timed out, and shows no other level.
test('a refused change rejects with the reason and keeps the level', async () => {
  const { level, hook } = await start();
  put = async () => json(404, { code: 'SESSION_UNKNOWN', error: 'no such session' });
  await act(async () => { await expect(hook().setAccess('s1', 'type')).rejects.toThrow('no such session'); });
  expect(level()).toBe('private');
});

test('a change with no answer in time rejects as a timeout and keeps the level', async () => {
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
  const { level, hook } = await start();
  put = (init) => new Promise((_r, reject) => { init.signal!.addEventListener('abort', () => reject(init.signal!.reason)); });
  let error: unknown;
  await act(async () => {
    const change = hook().setAccess('s1', 'type').catch((e) => { error = e; });
    deadline.abort(new DOMException('late', 'TimeoutError'));
    await change;
  });
  expect(isTimeout(error)).toBe(true);
  expect(level()).toBe('private');
});
