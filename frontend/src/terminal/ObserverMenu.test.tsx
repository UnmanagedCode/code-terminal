import { describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ObserverMenu } from './ObserverMenu';

const observer = (id: string, paused = false) => ({ id, label: `label ${id}`, paused });

function open(observers = [observer('a')]) {
  const onStop = vi.fn();
  const onFocusTerminal = vi.fn();
  render(<ObserverMenu observers={observers} onStop={onStop} onFocusTerminal={onFocusTerminal} />);
  const button = screen.getByRole('button', { name: /^Observed by / });
  fireEvent.click(button);
  return { button, onStop, onFocusTerminal };
}

describe('ObserverMenu', () => {
  // Invariant: the button names every observer and says when the terminal is paused.
  test.each([
    [[observer('a')], 'Observed by label a'],
    [[observer('a'), observer('b', true)], 'Observed by label a, label b, terminal paused'],
  ])('accessible name %#', (observers, name) => {
    render(<ObserverMenu observers={observers} onStop={() => {}} onFocusTerminal={() => {}} />);
    expect(screen.getByRole('button', { name }).getAttribute('aria-haspopup')).toBe('menu');
  });

  test('the menu says which observer the terminal is paused for', () => {
    open([observer('a'), observer('b', true)]);
    expect(screen.getByRole('menu', { name: 'Observers' })).toBeTruthy();
    expect(screen.getAllByText('The terminal is paused for it')).toHaveLength(1);
  });

  test('Stop observing hands back that observer and closes the menu', () => {
    const { onStop, onFocusTerminal } = open([observer('a'), observer('b')]);
    fireEvent.click(screen.getAllByRole('menuitem', { name: 'Stop observing' })[1]);
    expect(onStop.mock.calls).toEqual([[observer('b')]]);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(onFocusTerminal).not.toHaveBeenCalled();
  });

  // Invariant: focus is not left on a button that goes away with its last observer.
  test('stopping the only observer gives focus to the terminal', () => {
    const { onFocusTerminal } = open();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Stop observing' }));
    expect(onFocusTerminal).toHaveBeenCalledTimes(1);
  });

  // Invariant: a tap that did not take focus from the terminal never gives it focus, so no soft keyboard opens.
  test('stopping the only observer after a tap from elsewhere leaves the terminal alone', () => {
    const onFocusTerminal = vi.fn();
    render(<ObserverMenu observers={[observer('a')]} onStop={() => {}} onFocusTerminal={onFocusTerminal} />);
    const button = screen.getByRole('button', { name: /^Observed by / });
    fireEvent.pointerDown(button);
    fireEvent.click(button, { detail: 1 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Stop observing' }), { detail: 1 });
    expect(onFocusTerminal).not.toHaveBeenCalled();
  });

  // Invariant: an open menu keeps focus when the focused row's observer goes.
  test('focus stays in the menu when the focused row disappears', () => {
    const { rerender } = render(<ObserverMenu observers={[observer('a'), observer('b')]} onStop={() => {}} onFocusTerminal={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: /^Observed by / }));
    screen.getAllByRole('menuitem')[1].focus();
    rerender(<ObserverMenu observers={[observer('a')]} onStop={() => {}} onFocusTerminal={() => {}} />);
    expect(document.activeElement).toBe(screen.getByRole('menuitem'));
  });

  // Invariant: focus in a menu that goes with its last observer moves to the terminal.
  test('the menu going away with focus in it hands focus to the terminal', () => {
    const onFocusTerminal = vi.fn();
    const { unmount } = render(<ObserverMenu observers={[observer('a')]} onStop={() => {}} onFocusTerminal={onFocusTerminal} />);
    fireEvent.click(screen.getByRole('button', { name: /^Observed by / }));
    unmount();
    expect(onFocusTerminal).toHaveBeenCalledTimes(1);
  });
});
