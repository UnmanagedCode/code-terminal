import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

const MARGIN = 8;

type Place = { left: number; top: number; maxHeight: number };

// Under `opener` with right edges aligned (left edges when that would run off the
// left), above it when there is no room below, and always inside the viewport.
function placeAt(opener: HTMLElement, menu: HTMLElement): Place {
  const at = opener.getBoundingClientRect();
  const { clientWidth, clientHeight } = document.documentElement;
  const { width } = menu.getBoundingClientRect();
  const preferred = at.right - width >= MARGIN ? at.right - width : at.left;
  const left = Math.max(MARGIN, Math.min(preferred, clientWidth - width - MARGIN));
  const maxHeight = Math.max(0, clientHeight - 2 * MARGIN);
  // The height it wants, whatever `max-height` cuts off now.
  const height = Math.min(menu.scrollHeight + menu.offsetHeight - menu.clientHeight, maxHeight);
  const lowest = clientHeight - MARGIN - height;
  const above = at.top - height;
  const top = at.bottom <= lowest ? at.bottom : above >= MARGIN ? above : lowest;
  return { left, top: Math.max(MARGIN, top), maxHeight };
}

// A `role="menu"` popup in `document.body`, where no scroll box can clip it. It
// stays with its opener when the page resizes or scrolls: on a phone, opening it
// takes focus from the terminal, the soft keyboard goes away and the page resizes.
// The checked item, else the first, is focused on open; ↑/↓ move; Esc and a press
// outside close it. `onClose(true)` asks the owner to give focus back. A press on
// the opener is left to the opener's own click.
export function Popup({ label, opener, className = '', onClose, children }: {
  label: string; opener: HTMLElement; className?: string; onClose(refocus: boolean): void; children: ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<Place>({ left: MARGIN, top: MARGIN, maxHeight: 0 });
  const close = useRef(onClose);
  close.current = onClose;

  // The item focus was last on, to tell when a change of the content removed it.
  const focused = useRef<Element | null>(null);
  useLayoutEffect(() => {
    if (focused.current && !focused.current.isConnected && document.activeElement === document.body) items()[0]?.focus();
  });

  const follow = useRef(() => {});
  follow.current = () => {
    const next = placeAt(opener, root.current!);
    if (next.left !== place.left || next.top !== place.top || next.maxHeight !== place.maxHeight) setPlace(next);
  };
  // After every render, since the page's own changes can move the opener too.
  useLayoutEffect(() => follow.current());

  const items = () => [...(root.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? [])];
  useEffect(() => {
    (items().find((i) => i.getAttribute('aria-checked') === 'true') ?? items()[0])?.focus();
    const move = () => follow.current();
    document.addEventListener('scroll', move, true);
    window.addEventListener('resize', move);
    return () => {
      document.removeEventListener('scroll', move, true);
      window.removeEventListener('resize', move);
    };
  }, []);
  useEffect(() => {
    const away = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!root.current?.contains(t) && !opener.contains(t)) close.current(false);
    };
    document.addEventListener('pointerdown', away, true);
    return () => document.removeEventListener('pointerdown', away, true);
  }, [opener]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    const all = items();
    const at = all.indexOf(document.activeElement as HTMLElement);
    if (e.key === 'ArrowDown') all[(at + 1) % all.length]?.focus();
    else if (e.key === 'ArrowUp') all[(at - 1 + all.length) % all.length]?.focus();
    else if (e.key === 'Escape') onClose(true);
    else return;
    e.preventDefault();
    e.stopPropagation();
  };

  return createPortal(
    <div className={`menu ${className}`.trim()} role="menu" aria-label={label} ref={root} onKeyDown={onKeyDown} onFocus={(e) => { focused.current = e.target; }} style={place}>{children}</div>,
    document.body,
  );
}
