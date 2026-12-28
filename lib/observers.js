// Who observes which shell (docs/observing.md): what each was told and consumed,
// when news is due, when a terminal is held for it and how observing ends. It
// does no I/O of its own: cc is reached through `cc` and `link`.
import { DEAD, labelOf } from './callers.js';
import { FIRST_PROMPT_MS } from './commandTracker.js';
import { Covered } from './covered.js';
import { endedBlock, messageText, newsBlock, noticeText, screenNews } from './observerMessages.js';
import { RETRY_MS, createObserverPost } from './observerPost.js';
import { OBSERVED_MAX_CHARS } from './outputLog.js';
import { QUIET_SETTLED_MS } from './shellType.js';

export const QUIET_DEFAULT_MS = 5000;
// How often a program that never falls silent is reported.
export const BUSY_REPORT_MS = 60_000;

export function createObservers({ cc, link, manager, clock, log, maxChars = OBSERVED_MAX_CHARS }) {
  // Per observed shell: {session, off, list: Map<cc session id, observation>}.
  const shells = new Map();
  // Per cc session, the ended observations it was not told about yet.
  const endings = new Map();
  let stopped = false;
  let fetching = null;
  let queued = null;
  // Set while a look that failed waits to be tried again.
  let lookRetry = null;

  // cc's session rows, from a fetch that starts after this call; calls made while one runs share the next.
  function list() {
    if (!fetching) {
      fetching = cc.listInstances().finally(() => { fetching = null; });
      return fetching;
    }
    queued ??= fetching.catch(() => {}).then(() => { queued = null; return list(); });
    return queued;
  }

  // A rewind, prune or model switch keeps the row listed, dead, with `rewriteBlocksPrompts`: not an end.
  const rowOf = (rows, id) => rows.find((r) => r?.sessionId === id && !(DEAD.has(r.status) && !r.rewriteBlocksPrompts)) ?? null;

  const observationsOf = (id) => [...shells.values()].flatMap((shell) => shell.list.get(id) ?? []);
  const observerIds = () => new Set([...shells.values()].flatMap((shell) => [...shell.list.keys()]).concat([...endings.keys()]));
  const find = (id, shellId) => shells.get(shellId)?.list.get(id) ?? null;
  const exists = (o) => find(o.id, o.session.id) === o;

  const post = createObserverPost({
    cc, list, rowOf, clock, log,
    source: { hasNotice, hasNews, notice, news, ended },
  });

  // Hints that arrive while the list is being looked at lead to one more look.
  let looking = false;
  let lookAgain = false;
  async function look() {
    if (looking) { lookAgain = true; return; }
    looking = true;
    clock.clearTimeout(lookRetry);
    try {
      do {
        lookAgain = false;
        // Only those observing before the fetch: it cannot miss them.
        const ids = observerIds();
        const rows = await list();
        if (stopped) return;
        for (const id of ids) {
          const row = rowOf(rows, id);
          if (!row) { ended(id); continue; }
          relabel(id, labelOf(row));
          post.changed(id);
        }
      } while (lookAgain);
    } catch (e) {
      log.warn(`observers: cannot list the sessions: ${e.message}`);
      // No other hint may come, and a session that ended must not keep a terminal held.
      if (!stopped) lookRetry = clock.setTimeout(() => { void look(); }, RETRY_MS);
    } finally {
      looking = false;
    }
  }

  // The link stays open while there is anyone to tell something.
  function maintainLink() {
    if (shells.size > 0 || endings.size > 0) link.open(() => { void look(); });
    else {
      link.close();
      clock.clearTimeout(lookRetry);
    }
  }

  // A session's name can change while it observes.
  function relabel(id, label) {
    for (const shell of shells.values()) {
      const o = shell.list.get(id);
      if (!o || o.label === label) continue;
      o.label = label;
      publish(shell);
    }
  }

  // What the page shows of a shell's observers, and whether its terminal is held.
  function publish(shell) {
    shell.session.setObservers([...shell.list.values()].map(({ id, label, paused }) => ({ id, label, paused })));
  }

  function retain(shell) {
    const floor = Math.min(...[...shell.list.values()].map((o) => o.read.next));
    shell.session.output.retain({ limit: maxChars, floor });
  }

  // After the output or what `o` consumed changed.
  function checkPause(o) {
    const { end } = o.session.output;
    const was = o.paused;
    if (!o.paused && end - o.read.next >= maxChars) {
      o.paused = true;
      o.pauses++;
    } else if (o.paused && o.read.next >= end) {
      o.paused = false;
      o.noticed = false;
    }
    return o.paused !== was;
  }

  const untold = (o) => o.told.gaps(o.session.output.end).length > 0;

  function isDue(o) {
    if (o.wake === 'commands') return o.finished.length > 0;
    if (o.newsAt === null) return false;
    return clock.now() - o.session.lastOutputAt >= o.quietMs || clock.now() - o.newsAt >= BUSY_REPORT_MS;
  }

  // One timer per observation of new output; when it fires early, it is set again.
  function schedule(o) {
    if (o.wake !== 'output' || o.newsAt === null || o.timer !== null) return;
    if (isDue(o)) return void post.poke(o.id);
    const due = Math.min(o.session.lastOutputAt + o.quietMs, o.newsAt + BUSY_REPORT_MS);
    o.timer = clock.setTimeout(() => { o.timer = null; schedule(o); }, Math.max(1, Math.ceil(due - clock.now())));
  }

  function clearTimers(o) {
    clock.clearTimeout(o.timer);
    clock.clearTimeout(o.promptTimer);
    o.timer = null;
    o.promptTimer = null;
  }

  // The one way observing ends. `why`: what the observer is told, or null.
  function end(o, why) {
    const shell = shells.get(o.session.id);
    if (shell?.list.get(o.id) !== o) return;
    shell.list.delete(o.id);
    clearTimers(o);
    const { session } = o;
    // What it was not told is worked out when this is sent: a message on its way may still tell some of it.
    if (why) endings.set(o.id, [...(endings.get(o.id) ?? []), { why, o, at: session.output.end }]);
    if (shell.list.size > 0) retain(shell);
    else {
      // An ended shell keeps what it has until its pane is closed.
      if (session.state.kind === 'running') session.output.retain();
      shell.off();
      shells.delete(session.id);
    }
    publish(shell);
    maintainLink();
    if (why) void post.poke(o.id);
  }

  // The cc session is gone: nobody is left to tell.
  function ended(id) {
    for (const o of observationsOf(id)) end(o, null);
    endings.delete(id);
    post.forget(id);
    maintainLink();
  }

  function onChange(shell, what, command) {
    const { session } = shell;
    const all = [...shell.list.values()];
    if (what === 'finished') {
      for (const o of all.filter((x) => x.wake === 'commands')) {
        o.finished.push(command);
        void post.poke(o.id);
      }
    } else if (what === 'output') {
      let paused = false;
      for (const o of all) {
        if (o.wake === 'commands' && session.commands.reporting === 'no') {
          end(o, 'unsupported');
          continue;
        }
        // Right after a command of its own, output is the shell's next prompt.
        if (o.newsAt === null && clock.now() - o.ownCommandAt >= QUIET_SETTLED_MS && untold(o)) o.newsAt = clock.now();
        schedule(o);
        if (checkPause(o)) paused = true;
      }
      if (paused && shells.get(session.id) === shell) {
        publish(shell);
        // A notice can go during a turn, so it does not wait for what holds the news.
        for (const o of shell.list.values()) if (o.paused && !o.noticed) post.changed(o.id);
      }
    } else if (what === 'access' && session.access === 'private') {
      for (const o of all) end(o, 'private');
    } else if (what === 'state' && session.state.kind !== 'running') {
      for (const o of all) end(o, 'ended');
    }
  }

  function hasNotice(id) {
    return observationsOf(id).some((o) => o.paused && !o.noticed);
  }

  function hasNews(id) {
    return endings.has(id) || observationsOf(id).some(isDue);
  }

  // The buffer-full notice of one pause, sent alone.
  function notice(id) {
    const o = observationsOf(id).find((x) => x.paused && !x.noticed);
    if (!o) return null;
    const { pauses } = o;
    return {
      text: noticeText(o.session.id, { from: o.read.next, to: o.session.output.end }),
      commit: () => { if (o.paused && o.pauses === pauses) o.noticed = true; },
    };
  }

  // One message of all that is due and all endings, built at the moment of sending.
  async function news(id) {
    const due = observationsOf(id).filter(isDue);
    const screens = new Map();
    await Promise.all(due.filter((o) => o.wake === 'output').map(async (o) => {
      // Noted before the flush, so the screen is never older than the position.
      const position = o.session.output.end;
      screens.set(o, { position, screen: await o.session.flush(() => o.session.screen()) });
    }));
    // From here on nothing awaits: what ended meanwhile is left out.
    const blocks = [];
    const commits = [];
    // A tool's answer may have told it all while the screens were taken.
    for (const o of due.filter((x) => exists(x) && (x.wake === 'commands' ? x.finished.length > 0 : x.newsAt !== null))) {
      const { session } = o;
      const view = screens.get(o);
      const from = view?.screen.fullScreen ? session.output.screenFrom(view.position) : null;
      // A screen the observer already saw is not sent again with what was printed before it.
      if (from !== null && o.told.gaps(view.position).some(([, to]) => to > from)) {
        const { screen, position } = view;
        const block = screenNews({ session, screen, from, position, gaps: o.told.gaps(from) });
        blocks.push(block.text);
        commits.push(() => commitNews(o, { to: position, shown: block.shown }));
        continue;
      }
      const commands = o.wake === 'commands' ? [...o.finished] : [];
      // With the screen left out, up to where it was seen: newer output is not in this message.
      const to = o.wake === 'commands' ? commands.at(-1).to : from === null ? session.output.end : view.position;
      // What a full-screen program printed since `from` is on its screen, not in the output.
      const block = newsBlock({ session, gaps: o.told.gaps(from ?? to), commands });
      blocks.push(block.text);
      commits.push(() => commitNews(o, { to, shown: block.shown, commands }));
    }
    const sent = [...(endings.get(id) ?? [])];
    for (const { why, o, at } of sent) {
      const { session } = o;
      const gaps = o.told.gaps(at);
      blocks.push(endedBlock({ why, session, gaps, commands: o.finished, position: gaps[0]?.[0] ?? at, closed: manager.get(session.id) !== session }));
    }
    if (blocks.length === 0) return null;
    return {
      text: messageText(blocks),
      commit() {
        for (const commit of commits) commit();
        const left = (endings.get(id) ?? []).filter((e) => !sent.includes(e));
        if (left.length > 0) endings.set(id, left);
        else endings.delete(id);
        maintainLink();
      },
    };
  }

  function commitNews(o, { to, shown, commands = [] }) {
    o.told.add(0, to);
    o.finished = o.finished.filter((c) => !commands.includes(c));
    // What came meanwhile is new news.
    o.newsAt = untold(o) ? clock.now() : null;
    consumed(o, shown);
    if (exists(o)) schedule(o);
  }

  // `o` consumed the ranges `shown`.
  function consumed(o, shown) {
    for (const [from, to] of shown) o.read.add(from, to);
    if (!exists(o)) return;
    const shell = shells.get(o.session.id);
    retain(shell);
    if (checkPause(o)) publish(shell);
  }

  return {
    // Observes `session` for the cc session `caller`, or changes what it chose; returns where the report starts.
    observe(caller, session, { wake, quietMs }) {
      let shell = shells.get(session.id);
      if (!shell) {
        shell = { session, list: new Map() };
        shell.off = session.onChange((what, detail) => onChange(shell, what, detail));
        shells.set(session.id, shell);
      }
      let o = shell.list.get(caller.sessionId);
      const change = o && o.wake !== wake;
      if (o) clearTimers(o);
      else {
        const start = session.output.end;
        o = {
          id: caller.sessionId, session, read: new Covered(start), told: new Covered(start), finished: [], newsAt: null,
          ownCommandAt: -Infinity, paused: false, pauses: 0, noticed: false, timer: null, promptTimer: null,
        };
        shell.list.set(o.id, o);
      }
      Object.assign(o, { label: caller.label, wake, quietMs });
      if (change) {
        o.finished = [];
        o.newsAt = wake === 'output' && untold(o) ? clock.now() : null;
      }
      if (wake === 'commands' && session.commands.reporting === 'unknown') {
        o.promptTimer = clock.setTimeout(() => { if (session.commands.reporting !== 'yes') end(o, 'unsupported'); }, FIRST_PROMPT_MS);
      }
      // An ending not yet told is overtaken: the session observes the shell again.
      const untoldEndings = (endings.get(o.id) ?? []).filter((e) => e.o.session !== session);
      if (untoldEndings.length > 0) endings.set(o.id, untoldEndings);
      else endings.delete(o.id);
      retain(shell);
      publish(shell);
      maintainLink();
      schedule(o);
      // Finds a session that ended since it was looked up.
      void look();
      return { position: o.told.next };
    },

    // The observer's own stop: it is told nothing.
    stopObserving(id, shellId) {
      const o = find(id, shellId);
      if (o) end(o, null);
    },

    // The user's stop; whether `id` observed the shell.
    userStop(shellId, id) {
      const o = find(id, shellId);
      if (o) end(o, 'stopped');
      return o !== null;
    },

    observing: (id, shellId) => find(id, shellId) !== null,
    paused: (id, shellId) => find(id, shellId)?.paused ?? false,
    // The positions `id` has yet to consume.
    held(id, shellId) {
      const o = find(id, shellId);
      return o && { from: o.read.next, to: o.session.output.end };
    },
    // How much of what lies before `to` `id` has not consumed.
    unread(id, shellId, to) {
      return find(id, shellId)?.read.gaps(to).reduce((n, [a, b]) => n + b - a, 0) ?? 0;
    },

    // A tool's answer is ready for `seen.id`: `shown` are the ranges of output it holds in full.
    // It counts only while the turn that asked for it goes on: cc does not hang up on the call
    // of a turn it interrupted (docs/observing.md → Consumed and told).
    async delivered(seen, shown, signal) {
      if (!seen || !find(seen.id, seen.shell)) return;
      try {
        const row = rowOf(await list(), seen.id);
        // Only `turn`: a session that is being rewritten, dead for the moment, gets no answer either.
        if (row?.status !== 'turn' || row.interrupting || row.turnEndSeq !== seen.turnEndSeq) return;
      } catch (e) {
        log.warn(`observers: cannot tell whether session ${seen.id} got its answer: ${e.message}`);
        return;
      }
      const o = find(seen.id, seen.shell);
      if (!o || signal?.aborted) return;
      const { kind, mode, view, from, position, reason, commands = [], typedAt, screenCut = false } = seen;
      const screen = view === 'screen';
      // A screen with no full-screen program cannot be mapped to positions; one with it
      // holds what was printed since that program went full-screen.
      const counts = !screen || (seen.fullScreen && !screenCut);
      const since = screen ? o.session.output.screenFrom(position) : from;
      if (mode === 'skip') {
        o.finished = o.finished.filter((c) => c.to > position);
      } else if (kind === 'own') {
        o.finished = o.finished.filter((c) => !commands.some((r) => r.from === c.from && r.to === c.to));
      }
      if (counts) for (const [a, b] of [[mode === 'skip' ? 0 : since, position], ...shown]) o.told.add(a, b);
      // The caller's own input, echo included, is no news to it, also where a screen holds only what
      // came after a program went full-screen. Told, not consumed.
      if (typedAt !== undefined) o.told.add(typedAt, position);
      if (reason === 'command') o.ownCommandAt = seen.endedAt;
      // What is untold can only be what was printed since: the next prompt.
      const prompt = reason === 'command' && o.told.gaps(o.session.output.end).every(([a]) => a >= position);
      if (prompt || !untold(o)) o.newsAt = null;
      if (mode === 'skip') consumed(o, [[0, position]]);
      else if (counts && mode !== 'peek') consumed(o, screen ? [...shown, [since, position]] : shown);
    },

    // Forgets everything, telling nobody: the backend is shutting down.
    stop() {
      stopped = true;
      clock.clearTimeout(lookRetry);
      post.stop();
      for (const shell of shells.values()) {
        shell.off();
        for (const o of shell.list.values()) clearTimers(o);
      }
      shells.clear();
      endings.clear();
      link.close();
    },
  };
}
