import { afterEach, expect, test } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import type { SessionInfo } from '../api';
import { killWarning } from './killWarning';

afterEach(cleanup);

const shell = (name: string | null): SessionInfo => ({
  id: String(name) + Math.random(), ordinal: 1, project: 'alpha', worktree: null, state: { kind: 'running' }, title: '', access: 'type', openedBy: name === null ? 'user' : 'agent', name, observers: [],
});
const text = (rows: SessionInfo[] | null) => render(<p>{killWarning(rows)}</p>).container.textContent;

// Invariant: without agent shells the warning counts, and says nothing of agents.
test('the user\'s own shells are only counted', () => {
  expect(text([shell(null)])).toBe('1 running shell will be killed.');
  expect(text([shell(null), shell(null)])).toBe('2 running shells will be killed.');
});

// Invariant: every shell an agent opened is counted and named, as text.
test('agent shells are counted and named', () => {
  expect(text([shell(null), shell('dev server'), shell(null)])).toBe('3 running shells will be killed. An agent opened 1 of them: “dev server”.');
  expect(text([shell('a'), shell('<b>b</b>')])).toBe('2 running shells will be killed. Agents opened 2 of them: “a”, “<b>b</b>”.');
  expect(text([shell('a')])).toBe('1 running shell will be killed. An agent opened it: “a”.');
  expect(document.querySelector('p b')).toBeNull();
});

// Invariant: an unknown list promises nothing, and says agents' shells may be among them.
test('without a listing it warns of both kinds', () => {
  expect(text(null)).toBe('Running shells, if any, will be killed, including ones agents opened.');
});
