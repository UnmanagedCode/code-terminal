import { useRef } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { AccessLevel } from '../../../shared/terminal.js';
import { AccessSwitch } from './AccessSwitch';

afterEach(cleanup);

function Pane(p: { level?: AccessLevel; held?: boolean; onChange?(l: AccessLevel): Promise<void> }) {
  const input = useRef<HTMLTextAreaElement>(null);
  return (
    <>
      <div className="pane-terminal"><textarea ref={input} aria-label="terminal" /></div>
      <AccessSwitch level={p.level ?? 'private'} held={p.held ?? false} onChange={p.onChange ?? (async () => {})} onFocusTerminal={() => input.current!.focus()} />
    </>
  );
}
const button = () => screen.getByRole('button', { name: /^Agent access: / });
const terminal = () => screen.getByRole('textbox', { name: 'terminal' });
const item = (name: string) => screen.getByRole('menuitemradio', { name });
// A press as the browser delivers it: focus moves to the button between pointerdown and click.
const press = () => { fireEvent.pointerDown(button()); button().focus(); fireEvent.click(button()); };
const pressKey = () => { button().focus(); fireEvent.keyDown(button(), { key: 'Enter' }); fireEvent.click(button()); };

// Invariant: the level can be told without opening anything, and in the menu exactly one is current.
test.each<[AccessLevel, string]>([['private', 'Private'], ['read', 'Agents can read'], ['type', 'Agents can type']])('at %s the button is named for it and only its item is checked', (level, label) => {
  render(<Pane level={level} />);
  expect(button().getAttribute('aria-label')).toBe(`Agent access: ${label}`);
  fireEvent.click(button());
  const checked = screen.getAllByRole('menuitemradio').filter((i) => i.getAttribute('aria-checked') === 'true');
  expect(checked).toEqual([item(label)]);
});

// Invariant: the switch shows the level it is given, never the one asked for, and a second choice cannot race the first.
test('while a change is under way the switch shows the given level, is busy and takes no other choice', async () => {
  let settle!: () => void;
  const onChange = vi.fn(() => new Promise<void>((r) => { settle = r; }));
  const { rerender } = render(<Pane onChange={onChange} />);
  fireEvent.click(button());
  fireEvent.click(item('Agents can read'));
  expect(onChange.mock.calls).toEqual([['read']]);
  expect(button().getAttribute('aria-label')).toBe('Agent access: Private');
  expect(button().getAttribute('aria-busy')).toBe('true');
  fireEvent.click(button());
  expect(screen.queryByRole('menu')).toBeNull();
  rerender(<Pane level="read" onChange={onChange} />);
  expect(button().getAttribute('aria-label')).toBe('Agent access: Agents can read');
  expect(button().getAttribute('aria-busy')).toBe('true');
  await act(async () => { settle(); });
  expect(button().getAttribute('aria-busy')).toBe('false');
  fireEvent.click(button());
  expect(screen.getByRole('menu', { name: 'Agent access' })).toBeTruthy();
});

// Invariant: choosing what already holds asks the backend nothing.
test('choosing the current level only closes the menu', () => {
  const onChange = vi.fn(async () => {});
  render(<Pane level="read" onChange={onChange} />);
  fireEvent.click(button());
  fireEvent.click(item('Agents can read'));
  expect(screen.queryByRole('menu')).toBeNull();
  expect(onChange).not.toHaveBeenCalled();
});

// Invariant: a press from the terminal gives focus back to it, however the menu closes, so typing goes on.
test.each([
  ['a choice', () => fireEvent.click(item('Agents can type'))],
  ['Escape', () => fireEvent.keyDown(document.activeElement!, { key: 'Escape' })],
  ['a second press', press],
])('opened by a press while a terminal had focus, %s returns focus to the terminal', async (_n, close) => {
  render(<Pane />);
  terminal().focus();
  press();
  close();
  await act(async () => {});
  expect(screen.queryByRole('menu')).toBeNull();
  expect(document.activeElement).toBe(terminal());
});

// Invariant: a keyboard user stays where they were, also after an earlier press.
test('opened by keyboard, closing returns focus to the switch', async () => {
  render(<Pane />);
  terminal().focus();
  press();
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  pressKey();
  fireEvent.click(item('Agents can read'));
  await act(async () => {});
  expect(document.activeElement).toBe(button());
});

// Invariant: where the header has no room for the hint, its text is in the menu, and its fact in the name.
test('while the user\'s line keeps agents out, the name says so and the menu tells what to press', () => {
  render(<Pane level="type" held />);
  expect(button().getAttribute('aria-label')).toContain('agents wait until you press Enter or Ctrl+C');
  fireEvent.click(button());
  expect(screen.getByRole('menu').textContent).toContain('press Enter or Ctrl+C');
});
