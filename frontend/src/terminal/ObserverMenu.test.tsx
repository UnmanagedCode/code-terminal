import { describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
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

  // Invariant: the chip's visible label is the observer count ("1 observer", "2 observers") and names no observer.
  test.each([
    ['1 observer', [observer('a')]],
    ['2 observers', [observer('a'), observer('b')]],
  ])('the visible label reads "%s"', (label, observers) => {
    render(<ObserverMenu observers={observers} onStop={() => {}} onFocusTerminal={() => {}} />);
    const button = screen.getByRole('button', { name: /^Observed by / });
    expect(within(button).getByText(label, { exact: true })).toBeTruthy();
    for (const o of observers) expect(button.textContent).not.toContain(o.label);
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

  // A menu beside a stand-in terminal, opened as `by` says; 'terminal' and 'elsewhere' are where a pointer press took focus from.
  function beside(by: 'keyboard' | 'terminal' | 'elsewhere', observers = [observer('a')]) {
    const onFocusTerminal = vi.fn();
    const view = (now: typeof observers) => (
      <>
        <div className="pane-terminal"><textarea aria-label="terminal" /></div>
        <input aria-label="outside" />
        {now.length > 0 && <ObserverMenu observers={now} onStop={() => {}} onFocusTerminal={onFocusTerminal} />}
      </>
    );
    const { rerender } = render(view(observers));
    const button = screen.getByRole('button', { name: /^Observed by / });
    screen.getByLabelText(by === 'terminal' ? 'terminal' : 'outside').focus();
    if (by === 'keyboard') fireEvent.click(button);
    else {
      fireEvent.pointerDown(button);
      fireEvent.click(button, { detail: 1 });
    }
    return { button, onFocusTerminal, show: (now: typeof observers) => rerender(view(now)) };
  }

  // Invariant: a menu that goes with its last observer hands focus on only if it had it, and only to a terminal that
  // had it before the press or for a keyboard user.
  test.each([
    ['keyboard', true, 1],
    ['terminal', true, 1],
    ['elsewhere', true, 0],
    ['keyboard', false, 0],
    ['terminal', false, 0],
  ] as const)('the last observer going with the menu open: opened by %s, focus in the menu %s', (by, inMenu, calls) => {
    const { onFocusTerminal, show } = beside(by);
    expect(document.activeElement).toBe(screen.getByRole('menuitem'));
    if (!inMenu) screen.getByLabelText('outside').focus();
    show([]);
    expect(onFocusTerminal).toHaveBeenCalledTimes(calls);
  });

  // Invariant: after a stop, focus goes back to the terminal the press took it from.
  test('stopping the last observer after a press from the terminal returns focus to it', () => {
    const { onFocusTerminal } = beside('terminal');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Stop observing' }), { detail: 1 });
    expect(onFocusTerminal).toHaveBeenCalledTimes(1);
  });

  // Invariant: stopping one of several leaves focus on the button that stays, or on the terminal it came from.
  test.each([['terminal', 1], ['elsewhere', 0]] as const)('stopping one of several, opened from %s, keeps focus', (by, calls) => {
    const { button, onFocusTerminal } = beside(by, [observer('a'), observer('b')]);
    fireEvent.click(screen.getAllByRole('menuitem', { name: 'Stop observing' })[0], { detail: 1 });
    expect(onFocusTerminal).toHaveBeenCalledTimes(calls);
    if (by === 'elsewhere') expect(document.activeElement).toBe(button);
  });
});
