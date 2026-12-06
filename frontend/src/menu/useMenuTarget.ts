import { useCallback, useEffect, useRef, useState } from 'react';
import type { ProjectInfo } from '../api';
import { sameCheckout, type Checkout } from '../checkout';
import { replaceRoute } from '../route';
import { readMenuTarget, resolveMenuTarget, type MenuTarget } from './target';

type Options = {
  active(): Checkout | null;
  // Activates the tab of exactly `c` if one is already open, and says whether it did. It never
  // adds a tab (so nothing is built from the untrusted names) and must be synchronous.
  activateOpen(c: Checkout): boolean;
  refresh(): Promise<ProjectInfo[]>;
  // Takes the listing as the page's own copy; called only for a target that is still the latest.
  commit(projects: ProjectInfo[]): void;
  open(c: Checkout, projects: ProjectInfo[]): void;
  report(message: string): void;
};

export type MenuTargetState = {
  // The requested, unvalidated names of a target that is not open yet; show as text only.
  pending: Checkout | null;
  // Drops the pending target (a no-op when none is pending): its listing is still committed,
  // but neither opens it nor reports on it. Call from the user's own tab actions only.
  cancel(): void;
};

// Opens the checkout code-conductor's row ⋮ "Open terminal" names, on load and on cc's
// navigate (a popstate). The params are read during the first render: `useTabs`'s mount
// effect rewrites the URL, and would erase them first.
//
// A target whose tab is already open is activated at once; the fresh listing then validates it.
// Any other target is `pending` until that listing decides, and `pending` is seeded in the
// first render, so a fresh frame never paints the restored tab. A late listing never pulls the
// user away from a tab they moved to. The user's own tab actions cancel a pending target (via `cancel`).
export function useMenuTarget(o: Options): MenuTargetState {
  const [initial] = useState(() => readMenuTarget());
  const opts = useRef(o);
  opts.current = o;
  const latest = useRef(0);
  const cancelled = useRef(-1);
  // The mount effect has consumed the first-render target; a cancel before that cancels it.
  const consumed = useRef(false);
  const cancelledEarly = useRef(false);
  const [pending, setPending] = useState<Checkout | null>(() => (initial?.project ? { project: initial.project, worktree: initial.worktree } : null));
  const pendingRef = useRef(pending);
  const setPend = useCallback((v: Checkout | null) => {
    pendingRef.current = v;
    setPending(v);
  }, []);

  const cancel = useCallback(() => {
    if (!pendingRef.current) return;
    if (consumed.current) cancelled.current = latest.current;
    else cancelledEarly.current = true;
    setPend(null);
  }, [setPend]);

  useEffect(() => {
    let live = true;
    const consume = (t: MenuTarget) => {
      // Replaced before validating, so a reload or Back never repeats the click.
      replaceRoute(opts.current.active());
      const seq = ++latest.current;
      let instant = false;
      consumed.current = true;
      if (cancelledEarly.current) {
        cancelledEarly.current = false;
        cancelled.current = seq;
        setPend(null);
      } else if (t.project === null) setPend(null);
      else {
        const c = { project: t.project, worktree: t.worktree };
        instant = opts.current.activateOpen(c);
        setPend(instant ? null : c);
      }
      opts.current.refresh().then((list) => {
        if (!live || seq !== latest.current) return;
        opts.current.commit(list);
        if (cancelled.current === seq) return;
        const r = resolveMenuTarget(list, t);
        if (r.ok) {
          const a = opts.current.active();
          if (!instant || (a && sameCheckout(a, r.checkout))) opts.current.open(r.checkout, list);
        } else opts.current.report(r.message);
        setPend(null);
      }, (e) => {
        if (!live || seq !== latest.current || cancelled.current === seq) return;
        opts.current.report(e instanceof Error ? e.message : String(e));
        setPend(null);
      });
    };
    if (initial) consume(initial);
    const onPop = () => {
      const t = readMenuTarget();
      if (t) consume(t);
    };
    window.addEventListener('popstate', onPop);
    return () => {
      live = false;
      window.removeEventListener('popstate', onPop);
    };
  }, [initial, setPend]);

  return { pending, cancel };
}
