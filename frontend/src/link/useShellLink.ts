import { useCallback, useEffect, useRef, useState } from 'react';
import type { SessionInfo } from '../api';
import type { Checkout } from '../checkout';
import { readShellLink, replaceRoute } from '../route';

const GONE = "That link's shell is gone: it was closed, or the plugin restarted.";

type Options = {
  active(): Checkout | null;
  // A listing asked for now: the page's own copy can predate the shell.
  refresh(): Promise<SessionInfo[]>;
  isKilled(id: string): boolean;
  show(shell: SessionInfo): void;
  report(message: string): void;
  // Called when a link arrives: it takes the place of whatever was still opening.
  supersede(): void;
};

export type ShellLinkState = {
  // The page was loaded on a link whose shell is not known yet.
  opening: boolean;
  // Drops a link still being looked up. Stable.
  cancel(): void;
};

// Shows the shell an agent's link names (`&shell=<id>`), on load and on a popstate.
// The id is only compared with the backend's own listing: it goes into no request
// and no message, and the checkout comes from the shell's row, never from the URL.
// Tabs, layout and focus change only once the shell is found. The latest link wins.
export function useShellLink(o: Options): ShellLinkState {
  // Read in the first render: `useTabs`'s mount effect rewrites the URL.
  const [initial] = useState(() => readShellLink());
  const [opening, setOpening] = useState(initial !== null);
  const opts = useRef(o);
  opts.current = o;
  const latest = useRef(0);

  const cancel = useCallback(() => {
    latest.current++;
    setOpening(false);
  }, []);

  useEffect(() => {
    const consume = (id: string) => {
      // Swapped first, so the same link works again and Back never repeats it.
      replaceRoute(opts.current.active());
      opts.current.supersede();
      const seq = ++latest.current;
      opts.current.refresh().then((list) => {
        if (seq !== latest.current) return;
        const shell = list.find((s) => s.id === id);
        if (shell && !opts.current.isKilled(shell.id)) opts.current.show(shell);
        else opts.current.report(GONE);
        setOpening(false);
      }, (e) => {
        if (seq !== latest.current) return;
        opts.current.report(e instanceof Error ? e.message : String(e));
        setOpening(false);
      });
    };
    if (initial !== null) consume(initial);
    const onPop = () => {
      const id = readShellLink();
      if (id !== null) consume(id);
    };
    window.addEventListener('popstate', onPop);
    return () => {
      latest.current++;
      window.removeEventListener('popstate', onPop);
    };
  }, [initial]);

  return { opening, cancel };
}
