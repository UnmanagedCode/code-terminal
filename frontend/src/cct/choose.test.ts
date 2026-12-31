import { expect, test } from 'vitest';
import type { ProjectInfo, SessionInfo } from '../api';
import { checkoutToOpen, shellToAttach } from './choose';

const shell = (id: string, project: string, worktree: string | null = null, kind = 'running') =>
  ({ id, project, worktree, state: { kind } }) as SessionInfo;
const project = (name: string, worktrees: string[] = [], state = 'available') =>
  ({ name, terminal: { state }, worktrees: worktrees.map((w) => ({ name: w })) }) as unknown as ProjectInfo;
const alpha = { project: 'alpha', worktree: null };

// Invariant: the shell offered is the focused one, else one of the active checkout, else any.
test('the focused shell, else one of the active checkout, else any', () => {
  const all = [shell('b', 'beta'), shell('w', 'alpha', 'feat'), shell('a1', 'alpha'), shell('a2', 'alpha')];
  expect(shellToAttach(all, 'a2', alpha)?.id).toBe('a2');
  expect(shellToAttach(all, null, alpha)?.id).toBe('a1');
  expect(shellToAttach(all, 'gone', alpha)?.id).toBe('a1');
  expect(shellToAttach(all, null, { project: 'gamma', worktree: null })?.id).toBe('b');
  expect(shellToAttach(all, null, null)?.id).toBe('b');
});

test.each(['exited', 'failed', 'ended'])('a shell that is %s is never offered', (kind) => {
  expect(shellToAttach([shell('x', 'alpha', null, kind)], 'x', alpha)).toBeNull();
  expect(shellToAttach([shell('x', 'alpha', null, kind), shell('b', 'beta')], 'x', alpha)?.id).toBe('b');
});

test('the active checkout is opened, else the first project\'s main checkout', () => {
  const projects = [project('beta'), project('alpha', ['feat'])];
  expect(checkoutToOpen(projects, { project: 'alpha', worktree: 'feat' })).toEqual({ project: 'alpha', worktree: 'feat' });
  expect(checkoutToOpen(projects, null)).toEqual({ project: 'beta', worktree: null });
});

// Invariant: a checkout that cct could not open a shell in is never offered.
test.each([
  ['its project is gone', { project: 'gone', worktree: null }, []],
  ['its worktree is gone', { project: 'bad', worktree: 'gone' }, [project('bad', [], 'unavailable')]],
  ['its System has no terminals', { project: 'bad', worktree: null }, [project('bad', [], 'unavailable')]],
  ['its System is unreachable', { project: 'bad', worktree: null }, [project('bad', [], 'unreachable')]],
  ['its availability is unknown', { project: 'bad', worktree: null }, [project('bad', [], 'unknown')]],
  ['its project name starts with -', { project: '-x', worktree: null }, [project('-x')]],
  ['its worktree name starts with -', { project: 'bad', worktree: '-w' }, [project('bad', ['-w'], 'unavailable')]],
])('a checkout is not offered when %s', (_why, active, projects) => {
  expect(checkoutToOpen(projects, active)).toBeNull();
  expect(checkoutToOpen([...projects, project('zeta')], active)).toEqual({ project: 'zeta', worktree: null });
});

test('a gone worktree and a -named one give way to the main checkout of their project', () => {
  const main = { project: 'alpha', worktree: null };
  expect(checkoutToOpen([project('alpha')], { project: 'alpha', worktree: 'gone' })).toEqual(main);
  expect(checkoutToOpen([project('alpha', ['-w'])], { project: 'alpha', worktree: '-w' })).toEqual(main);
});

test('no checkout is offered when no project can open a shell, or none is listed yet', () => {
  expect(checkoutToOpen([project('alpha', [], 'unavailable'), project('-b')], null)).toBeNull();
  expect(checkoutToOpen([], alpha)).toBeNull();
  expect(checkoutToOpen(null, alpha)).toBeNull();
});
