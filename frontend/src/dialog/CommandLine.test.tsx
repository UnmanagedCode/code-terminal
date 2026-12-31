import { afterEach, expect, test, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { CommandLine } from './CommandLine';

const command = "./cct attach --endpoint 'http://[::1]:8787' 0b7c1f5e";
const button = () => screen.getByRole('button', { name: `Copy ${command}` });
const press = async () => { await act(async () => { fireEvent.click(button()); }); };
const status = () => screen.getByRole('status').textContent;

// What `execCommand('copy')` would take: the text selected when it is called.
function execCommand(answer: boolean) {
  const taken: string[] = [];
  Object.defineProperty(document, 'execCommand', {
    configurable: true,
    value: vi.fn((name: string) => { if (name === 'copy') taken.push(String(window.getSelection())); return answer; }),
  });
  return taken;
}

afterEach(() => {
  vi.unstubAllGlobals();
  delete (document as { execCommand?: unknown }).execCommand;
});

// Invariant: what is copied is exactly the command shown, and the result is announced.
test('Copy writes exactly the shown command to the clipboard and says so', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  render(<CommandLine command={command} />);
  expect(screen.getByText(command).tagName).toBe('CODE');
  await press();
  expect(writeText.mock.calls).toEqual([[command]]);
  expect(status()).toBe('Copied');
});

// Invariant: a page without the clipboard API, or refused by it, still copies.
test.each([
  ['there is no navigator.clipboard', {}],
  ['the clipboard refuses', { clipboard: { writeText: () => Promise.reject(new Error('denied')) } }],
])('when %s the command is selected and copied', async (_why, navigator) => {
  vi.stubGlobal('navigator', navigator);
  const taken = execCommand(true);
  render(<CommandLine command={command} />);
  await press();
  expect(taken).toEqual([command]);
  expect(status()).toBe('Copied');
});

test('when both ways fail it says so and leaves the command selected', async () => {
  vi.stubGlobal('navigator', {});
  execCommand(false);
  render(<CommandLine command={command} />);
  await press();
  expect(status()).toMatch(/not copied/i);
  expect(String(window.getSelection())).toBe(command);
});

// Invariant: "Copied" is told of the command it was said of.
test('another command in the same place is not marked as copied', async () => {
  vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
  const view = render(<CommandLine command={command} />);
  await press();
  view.rerender(<CommandLine command="./cct ls" />);
  expect(status()).toBe('');
});
