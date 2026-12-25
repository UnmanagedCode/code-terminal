// The level shown on a page that has just loaded. Alone in its file, so that `moment`, which
// counts for the whole page, still stands at its start when the pane hears its first level.
import { expect, test, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import type { ConnHandlers } from './socket';

let handlers: ConnHandlers | null = null;
vi.mock('./socket', () => ({
  connectSession: (_id: string, _size: unknown, h: ConnHandlers) => {
    handlers = h;
    return { sendInput() {}, resize() {}, sendColors() {}, close() {}, reattach() {} };
  },
}));

const { useSessions } = await import('../sessions/useSessions');
const { TerminalPane } = await import('./TerminalPane');

// The pane with the page's own listing state, before it has asked for any listing.
function Page() {
  const { sessions, listedAt } = useSessions(false);
  return <TerminalPane checkout={{ project: 'alpha', worktree: null }} pane={{ kind: 'pane', id: 'p1', sessionId: '0b7c1f5e-3c1a-4c1e-9d2a-1f2e3d4c5b6a' }} focused={false} onFocus={() => {}} onSplit={() => {}} onClose={() => {}}
    onSessionReplaced={() => {}} listed={sessions[0] ?? null} listedAt={listedAt} onSetAccess={async () => true} onProblem={() => {}} />;
}

// Invariant: a level heard is newer than no listing at all, from the very first stamp on.
test('the first level heard is shown though no listing was ever accepted', async () => {
  render(<Page />);
  await waitFor(() => expect(handlers).not.toBeNull());
  expect(screen.queryByRole('button', { name: /^Agent access: / })).toBeNull();
  act(() => handlers!.onAccess('type'));
  expect(screen.getByRole('button', { name: 'Agent access: Agents can type' })).toBeTruthy();
});
