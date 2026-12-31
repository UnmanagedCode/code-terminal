// The shell and the checkout the dialog's commands name.
import type { ProjectInfo, SessionInfo } from '../api';
import { checkoutPresence, sameCheckout, type Checkout } from '../checkout';

// A running shell: the focused pane's, else one of the active checkout, else any.
export function shellToAttach(sessions: SessionInfo[], focusedShell: string | null, active: Checkout | null): SessionInfo | null {
  const running = sessions.filter((s) => s.state.kind === 'running');
  return running.find((s) => s.id === focusedShell)
    ?? running.find((s) => active !== null && sameCheckout(s, active))
    ?? running[0] ?? null;
}

// Whether `cct open` can open a shell there. argparse reads a name starting with `-` as an option.
function canOpen(projects: ProjectInfo[], c: Checkout): boolean {
  const presence = checkoutPresence(projects, c);
  return presence.kind === 'present' && presence.project.terminal.state === 'available'
    && !c.project.startsWith('-') && !c.worktree?.startsWith('-');
}

// The active checkout, else the first main checkout a shell can be opened in.
export function checkoutToOpen(projects: ProjectInfo[] | null, active: Checkout | null): Checkout | null {
  if (!projects) return null;
  const mains = projects.map((p) => ({ project: p.name, worktree: null }));
  return [...(active ? [active] : []), ...mains].find((c) => canOpen(projects, c)) ?? null;
}
