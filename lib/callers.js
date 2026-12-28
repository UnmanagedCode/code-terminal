// Who is calling a tool: the cc session behind a call, and which shells it
// covers (docs/agent-shells.md → Scope).
import { Refusal } from './refusal.js';

// The project cc runs its conductor sessions in.
const CONDUCTOR_PROJECT = '.conduct';
export const DEAD = new Set(['exited', 'crashed']);

// The name a page shows for a session.
export const labelOf = (row) => row.displayLabel || row.title || row.sessionId.slice(0, 8);

const unknown = () => new Refusal(403, 'CALLER_UNKNOWN', "no live code-conductor session is making this call: use these tools from a cc session's own tool list");

export function createCallers({ cc }) {
  // `{sessionId, label, turnEndSeq, conductor, project, worktree, planMode}` of a session, asked of cc on
  // every call: a session's mode and life change without notice.
  return async function resolveCaller(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') throw unknown();
    const rows = await cc.listInstances();
    if (!Array.isArray(rows)) throw new Refusal(502, 'HOST_BAD_RESPONSE', "code-conductor's session list is not a list");
    const row = rows.find((r) => r?.sessionId === sessionId && !DEAD.has(r.status));
    if (!row) throw unknown();
    const worktree = row.worktree === null ? null : row.worktree?.worktreeName;
    if (typeof row.project !== 'string' || typeof row.mode !== 'string' || typeof row.status !== 'string' || (worktree !== null && typeof worktree !== 'string')) {
      throw new Refusal(502, 'HOST_BAD_RESPONSE', "code-conductor's session row lacks its project, worktree, mode or status");
    }
    // `turnEndSeq` counts the session's ended turns: it tells the turn that made this call from a later one.
    return {
      sessionId, label: labelOf(row), turnEndSeq: row.turnEndSeq, conductor: row.project === CONDUCTOR_PROJECT,
      project: row.project, worktree, planMode: row.mode === 'plan',
    };
  };
}

// A conductor covers every shell; any other session those of its exact checkout.
export const covers = (caller, session) =>
  caller.conductor || (session.project === caller.project && session.worktree === caller.worktree);
