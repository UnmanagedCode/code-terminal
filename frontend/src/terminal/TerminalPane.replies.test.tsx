// The pane with a real xterm (TerminalPane.test.tsx mocks it): what the pane
// itself sends when a program asks its terminal something.
import { beforeEach, expect, test, vi } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import type { ConnHandlers } from './socket';

let handlers: ConnHandlers | null = null;
const sendInput = vi.fn();
vi.mock('./socket', () => ({
  connectSession: (_id: string, _size: unknown, h: ConnHandlers) => {
    handlers = h;
    return { sendInput, resize() {}, sendColors() {}, close() {}, reattach() {} };
  },
}));

const { Terminal } = await import('@xterm/xterm');
const { TerminalPane } = await import('./TerminalPane');

const terminals = new Set<InstanceType<typeof Terminal>>();
const open = Terminal.prototype.open;
vi.spyOn(Terminal.prototype, 'open').mockImplementation(function (this: InstanceType<typeof Terminal>, el) {
  terminals.add(this);
  open.call(this, el);
});

beforeEach(() => {
  handlers = null;
  terminals.clear();
  sendInput.mockClear();
});

async function openPane() {
  render(<TerminalPane checkout={{ project: 'alpha', worktree: null }} pane={{ kind: 'pane', id: 'p1', sessionId: '0b7c1f5e-3c1a-4c1e-9d2a-1f2e3d4c5b6a' }} focused={false} onFocus={() => {}} onSplit={() => {}} onClose={() => {}} onSessionReplaced={() => {}} listed={null} listedAt={0} onSetAccess={async () => true} onProblem={() => {}} />);
  await waitFor(() => expect(handlers).not.toBeNull());
  const [term] = terminals;
  const print = async (text: string) => {
    handlers!.onBytes(new TextEncoder().encode(text));
    await new Promise<void>((r) => term.write('', r));
  };
  return { term, print };
}

test('the pane sends no reply to any query a program prints, and still sends what the user enters', async () => {
  const { term, print } = await openPane();
  const seen: string[] = [];
  term.onData((d) => seen.push(d));
  await print('\x1b]10;?\x07\x1b]11;?\x1b\\\x1b]12;?\x07\x1b]4;1;?\x07');
  expect(seen).toHaveLength(4); // xterm did answer the colour queries: it is the pane that drops them.
  await print('\x1b[c\x1b[>c\x1b[5n\x1b[6n\x1b[?6n\x1b[4$p\x1b[?12$p\x1bP$qm\x1b\\');
  expect(sendInput).not.toHaveBeenCalled();
  term.input('ls\r');
  term.paste('\x1b]11;rgb:0000/0000/0000\x1b\\');
  expect(sendInput.mock.calls.map(([d]) => d)).toEqual(['ls\r', '\x1b]11;rgb:0000/0000/0000\x1b\\']);
});
