import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import type { AccessLevel } from '../../../shared/terminal.js';
import { isTimeout } from '../api';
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

// Invariant: a change settles only once the list shows it, so the switch cannot fall back to the old level.
test('a confirmed change resolves with the backend\'s level, after a fresh listing', async () => {
  const { level, hook } = await start();
  let got: AccessLevel | null = null;
  await act(async () => { void hook().setAccess('s1', 'read').then((l) => { got = l; }); });
  expect(got).toBeNull();
  await listings[1]('read');
  expect(got).toBe('read');
  expect(level()).toBe('read');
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
