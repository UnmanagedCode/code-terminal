// A button that opens a `Popup` menu and gives focus back where it came from.
import { useRef, useState } from 'react';

// `onFocusTerminal`: called instead of focusing the button when the press that opened the menu took focus from a terminal.
export function useMenuButton(onFocusTerminal: () => void) {
  const button = useRef<HTMLButtonElement>(null);
  const [opener, setOpener] = useState<HTMLElement | null>(null);
  const fromTerminal = useRef(false);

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
    // For the button: `open` says whether a press now may open the menu.
    buttonProps: (open: boolean) => ({
      ref: button,
      'aria-haspopup': 'menu' as const,
      'aria-expanded': opener !== null,
      onPointerDown: () => { if (!opener) fromTerminal.current = !!document.activeElement?.closest('.pane-terminal'); },
      onKeyDown: () => { fromTerminal.current = false; },
      onClick: () => {
        if (opener) close(true);
        else if (open) setOpener(button.current);
      },
    }),
  };
}
