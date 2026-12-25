import { useEffect, useState } from 'react';

// How long a line keeps agents out before the page says so: ordinary typing never does.
export const HELD_HINT_DELAY_MS = 5000;

// True once `blocked` has held for HELD_HINT_DELAY_MS; false at once when it ends.
export function useHeldLine(blocked: boolean): boolean {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (!blocked) return;
    const timer = setTimeout(() => setHeld(true), HELD_HINT_DELAY_MS);
    return () => {
      clearTimeout(timer);
      setHeld(false);
    };
  }, [blocked]);
  return blocked && held;
}
