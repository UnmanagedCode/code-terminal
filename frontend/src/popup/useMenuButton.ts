export const terminalHasFocus = () => !!document.activeElement?.closest('.pane-terminal');

// A button that opens a `Popup` menu and gives focus back where it came from.
import { useRef, useState } from 'react';

// `onFocusTerminal`: called instead of focusing the button when the press that opened the menu took focus from a terminal.
export function useMenuButton(onFocusTerminal: () => void) {
  const button = useRef<HTMLButtonElement>(null);
  const [opener, setOpener] = useState<HTMLElement | null>(null);
  const fromTerminal = useRef(false);
  const byKeyboard = useRef(false);

  const close = (refocus: boolean) => {
    if (refocus) {
      if (fromTerminal.current) onFocusTerminal();
      else button.current?.focus();
    }
    setOpener(null);
  };
  return {
    opener,
    close,
    // Where focus belongs once the button is gone: true when the terminal is the place, because the menu
    // was opened from it or by keyboard. A tap from elsewhere must not bring up the soft keyboard.
    returnsToTerminal: () => fromTerminal.current || byKeyboard.current,
    // For the button: `open` says whether a press now may open the menu.
    buttonProps: (open: boolean) => ({
      ref: button,
      'aria-haspopup': 'menu' as const,
      'aria-expanded': opener !== null,
      onPointerDown: () => { if (!opener) fromTerminal.current = terminalHasFocus(); },
      onKeyDown: () => { fromTerminal.current = false; },
      onClick: (e: { detail: number }) => {
        if (opener) close(true);
        else if (open) {
          // A click no pointer made.
          byKeyboard.current = e.detail === 0;
          setOpener(button.current);
        }
      },
    }),
  };
}
