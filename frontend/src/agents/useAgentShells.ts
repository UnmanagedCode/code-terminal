import { useCallback, useEffect, useRef, useState } from 'react';
import type { SessionInfo } from '../api';
import { checkoutKey, sameCheckout, type Checkout } from '../checkout';
import { panes, type Layout } from '../layout/tree';
import { getItem, setItem } from '../storage';

const STORAGE_KEY = 'dismissed-agent-shells';

function loadDismissed(): string[] {
  try {
    const v: unknown = JSON.parse(getItem(STORAGE_KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((id) => typeof id === 'string') : [];
  } catch { return []; }
}

export type HiddenShells = { running: SessionInfo[]; ended: SessionInfo[] };

type Options = {
  // The listing, oldest first, without the shells this page killed.
  sessions: SessionInfo[];
  tabs: Checkout[];
  // The loaded layouts by checkout key.
  layouts: Record<string, Layout | null>;
  ensureLayout(c: Checkout): Promise<unknown>;
};

// The shells agents opened that no pane shows: the one to announce, and those of a
// checkout. Nothing is said about an open tab's shells until its layout is known.
export function useAgentShells({ sessions, tabs, layouts, ensureLayout }: Options) {
  const [dismissed, setDismissed] = useState(loadDismissed);
  const agents = sessions.filter((s) => s.openedBy === 'agent');
  const hasTab = (s: Checkout) => tabs.some((t) => sameCheckout(t, s));
  const unseen = (s: SessionInfo) => {
    const key = checkoutKey(s);
    return key in layouts && !panes(layouts[key]).some((p) => p.sessionId === s.id);
  };

  // Tabs whose layout has to be loaded before their agent shells can be judged.
  const unknown = tabs.filter((t) => !(checkoutKey(t) in layouts) && agents.some((s) => sameCheckout(s, t)));
  const loading = useRef(new Set<string>());
  useEffect(() => {
    for (const c of unknown) {
      const key = checkoutKey(c);
      if (loading.current.has(key)) continue;
      loading.current.add(key);
      // A failed load is tried again with the next listing.
      ensureLayout(c).catch(() => {}).finally(() => loading.current.delete(key));
    }
  });

  const announced = agents.filter((s) => s.state.kind === 'running' && !dismissed.includes(s.id) && (!hasTab(s) || unseen(s)));

  const dismiss = useCallback((id: string) => {
    const known = loadDismissed().filter((d) => sessions.some((s) => s.id === d));
    const next = [...known, id];
    setItem(STORAGE_KEY, JSON.stringify(next));
    setDismissed(next);
  }, [sessions]);

  const hiddenIn = (c: Checkout): HiddenShells => {
    const here = agents.filter((s) => sameCheckout(s, c) && unseen(s));
    return { running: here.filter((s) => s.state.kind === 'running'), ended: here.filter((s) => s.state.kind !== 'running') };
  };

  return { shell: announced[0] ?? null, more: Math.max(0, announced.length - 1), dismiss, hiddenIn };
}
