// Closes agent-opened shells whose worktree was deleted. Shells the user opened
// are never touched (docs/architecture.md → Worktree sweep).
import { Refusal } from './refusal.js';

const SWEEP_INTERVAL_MS = 15_000;
// Sweeps in a row that must miss the worktree: one bad listing closes nothing.
const MISSES_TO_CLOSE = 2;

export function createWorktreeSweep({ cc, manager, log, intervalMs = SWEEP_INTERVAL_MS }) {
  // Session id → sweeps in a row that missed its worktree.
  let misses = new Map();
  let timer = null;
  let sweeping = false;

  // `project`'s worktrees by name, none when cc no longer knows the project, or null when cc could not tell.
  async function worktreesOf(project) {
    try {
      const rows = await cc.listWorktrees(project);
      return Array.isArray(rows) ? new Map(rows.map((w) => [w.worktreeName, w])) : null;
    } catch (e) {
      if (e instanceof Refusal && e.code === 'PROJECT_UNKNOWN') return new Map();
      log.warn(`worktree sweep: ${project}: ${e.message}`);
      return null;
    }
  }

  async function sweep() {
    const shells = manager.all().filter((s) => s.openedBy === 'agent' && s.worktree !== null && s.state.kind === 'running');
    const next = new Map();
    await Promise.all([...new Set(shells.map((s) => s.project))].map(async (project) => {
      const worktrees = await worktreesOf(project);
      if (!worktrees) return; // Unknown: the shells stay, and their count starts again.
      for (const s of shells.filter((x) => x.project === project)) {
        const found = worktrees.get(s.worktree);
        const recreated = found && s.worktreeCreatedAt !== null && found.createdAt !== s.worktreeCreatedAt;
        if (found && !recreated) continue;
        const n = (misses.get(s.id) ?? 0) + 1;
        if (recreated || n >= MISSES_TO_CLOSE) {
          log.log(`closing shell ${s.id}: worktree ${s.project}/${s.worktree} was deleted`);
          manager.kill(s.id);
        } else next.set(s.id, n);
      }
    }));
    misses = next;
  }

  return {
    sweep,
    start() {
      timer = setInterval(() => {
        if (sweeping) return;
        sweeping = true;
        sweep().catch((e) => log.error(e)).finally(() => { sweeping = false; });
      }, intervalMs);
      timer.unref();
    },
    stop() { clearInterval(timer); },
  };
}
