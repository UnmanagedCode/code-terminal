import type { Checkout } from './checkout';

// The active tab lives in the query string (`?project=<p>[&worktree=<w>]`), never in the hash.

export function readRoute(search = location.search): Checkout | null {
  const q = new URLSearchParams(search);
  const project = q.get('project');
  if (!project) return null;
  return { project, worktree: q.get('worktree') || null };
}

// The shell an agent's link names beside the route; null without one.
export const readShellLink = (search = location.search): string | null => new URLSearchParams(search).get('shell') || null;

export function routeSearch(c: Checkout | null): string {
  if (!c) return '';
  const q = new URLSearchParams({ project: c.project });
  if (c.worktree) q.set('worktree', c.worktree);
  return `?${q}`;
}

// Mirrors `c` into the URL when it differs from what is there.
export function writeRoute(c: Checkout | null): void {
  const search = routeSearch(c);
  if (search === location.search) return;
  history.pushState(null, '', search || location.pathname);
}

// Swaps the URL for `c`'s route in place, leaving no history entry behind.
export function replaceRoute(c: Checkout | null): void {
  history.replaceState(null, '', routeSearch(c) || location.pathname);
}
