// The registry of live sessions: opening one through cc, finding, listing and
// killing them.
import crypto from 'node:crypto';
import { Refusal } from './refusal.js';
import { Session } from './session.js';

// Agent-opened shells one checkout may have, ended ones included.
export const AGENT_SHELLS_PER_CHECKOUT = 8;

export function createSessionManager({ cc, shellLaunch, probe, log }) {
  const sessions = new Map();
  // Per project, the last ordinal handed out: shells are numbered 1, 2, … and a number is never reused.
  const lastOrdinal = new Map();
  // Checkouts of the agent opens in flight, one entry each: they count toward the limit.
  const agentOpens = [];

  // A free id. The caller registers it before anything awaits, so two shells never share one.
  function newId() {
    let id;
    do id = crypto.randomBytes(4).toString('hex'); while (sessions.has(id));
    return id;
  }

  const inCheckout = (s, project, worktree) => s.project === project && s.worktree === worktree;

  function reserveAgentShell(project, worktree) {
    const held = agentOpens.filter((o) => inCheckout(o, project, worktree)).length
      + [...sessions.values()].filter((s) => s.openedBy === 'agent' && inCheckout(s, project, worktree)).length;
    if (held >= AGENT_SHELLS_PER_CHECKOUT) {
      throw new Refusal(409, 'SHELL_LIMIT', `this checkout already has ${held} agent-opened shells (ended ones count): close one with close_shell first`);
    }
    const reservation = { project, worktree };
    agentOpens.push(reservation);
    return () => agentOpens.splice(agentOpens.indexOf(reservation), 1);
  }

  return {
    // `openedBy` is 'user' or 'agent'; an agent's shell has a `name`, and in a
    // worktree the creation time of that worktree.
    async create({ project, worktree, cols, rows, openedBy = 'user', name = null, worktreeCreatedAt = null }) {
      const release = openedBy === 'agent' ? reserveAgentShell(project, worktree) : () => {};
      try {
        const place = await cc.projectLocation(project);
        const spec = await shellLaunch.specFor({ project, worktree, cols, rows, system: place.system, remoteId: place.remoteId });
        let upstream;
        try {
          upstream = await cc.openTerminal(spec);
        } catch (e) {
          probe.noteRefusal(place, e);
          throw e;
        }
        probe.noteSuccess(place);
        const ordinal = (lastOrdinal.get(project) ?? 0) + 1;
        lastOrdinal.set(project, ordinal);
        const s = new Session({ id: newId(), ordinal, project, worktree, upstream, cols, rows, log, openedBy, name, worktreeCreatedAt, reportsCommands: spec.argv !== undefined });
        sessions.set(s.id, s);
        return s;
      } finally {
        release();
      }
    },
    get: (id) => sessions.get(id),
    all: () => [...sessions.values()],
    list: () => [...sessions.values()].map((s) => s.info),
    kill(id) {
      const s = sessions.get(id);
      if (!s) return false;
      sessions.delete(id);
      s.kill();
      return true;
    },
    // Kills every session of one checkout (worktree null: the main checkout); returns how many.
    killCheckout(project, worktree) {
      let n = 0;
      for (const s of [...sessions.values()]) {
        if (inCheckout(s, project, worktree)) { this.kill(s.id); n++; }
      }
      return n;
    },
    closeAll() {
      for (const s of sessions.values()) s.kill();
      sessions.clear();
    },
  };
}
