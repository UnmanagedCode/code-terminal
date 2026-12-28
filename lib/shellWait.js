// Waits until a typed command finished, or a shell prints a text, goes quiet, settles or ends
// (docs/agent-shells.md → Waiting).
export const REAL_CLOCK = { now: () => performance.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t) };

// The finished `commands` of a tracker's status with their output in `log`;
// `missed` when part of one was already discarded.
export function readCommands(log, commands) {
  const read = commands.map(({ from, to }) => log.read(from, to));
  return { commands: commands.map(({ exitCode }, i) => ({ exitCode, output: read[i].text })), missed: read.some((r) => r.missed) };
}

// Resolves `{reason, match, commands, finished, untracked, missed}`, with `finished`
// the commands' `{exitCode, from, to}`; rejects when `signal`
// aborts, or with `whenPrivate()` once the user makes the shell private.
// `since`: where the output looked at starts. `callPosition`, `calledAt`: the
// output's end and the time, on `clock`, when the call came in. `typed`: the
// tracker's record of the input whose commands to wait for, or null.
// For typing (shellType.js): `quietMs` may be a function of the record's status,
// `untrackedEnds: false` waits on for a command that cannot be tracked, and
// `interrupted()` ends the wait, with that reason, once it is true, and
// `paused()` once the terminal waits for the caller to consume its output.
export function waitForShell({
  session, texts = [], quietMs, timeoutMs, since, callPosition = since, calledAt, typed = null, untrackedEnds = true, interrupted = () => false, paused = () => false, signal, whenPrivate, clock,
}) {
  const quietFor = typeof quietMs === 'function' ? quietMs : () => quietMs ?? Infinity;
  const log = session.output;
  const overlap = Math.max(0, ...texts.map((t) => t.length - 1));
  const startedAt = clock.now();
  // Quiet counts from here: the later of the call and the last output.
  const activeAt = () => Math.max(calledAt, session.lastOutputAt);
  let scanned = since;
  let timer;

  // The first of `texts` in output not looked at yet.
  function findText() {
    if (texts.length === 0) return null;
    const from = Math.max(since, scanned - overlap, log.start);
    const { text } = log.read(from);
    scanned = log.end;
    let best = null;
    for (const t of texts) {
      const at = text.indexOf(t);
      if (at >= 0 && (best === null || at < best.at)) best = { at, t };
    }
    if (!best) return null;
    const position = from + best.at;
    const end = position + best.t.length;
    return { text: best.t, line: log.lineAround(position, end), position, beforeCall: end <= callPosition };
  }

  const typedStatus = () => (typed ? session.commands.status(typed, { fullScreen: session.fullScreen }) : { done: false, untracked: null, commands: [], checkAt: Infinity });

  function outcome(status) {
    const { done, untracked } = status;
    if (interrupted()) return { reason: 'interrupted', match: null };
    const match = findText();
    if (match) return { reason: 'text', match };
    if (done) return { reason: 'command', match: null };
    if (session.state.kind !== 'running') return { reason: 'exit', match: null };
    if (untracked && untrackedEnds) return { reason: 'untracked', match: null };
    if (paused()) return { reason: 'paused', match: null };
    if (clock.now() - activeAt() >= quietFor(status)) return { reason: 'quiet', match: null };
    if (clock.now() - startedAt >= timeoutMs) return { reason: 'timeout', match: null };
    return null;
  }

  return new Promise((resolve, reject) => {
    const unsubscribe = session.onChange(tick);
    const onAbort = () => finish(reject, signal.reason);
    signal?.addEventListener('abort', onAbort);

    function finish(settle, value) {
      unsubscribe();
      signal?.removeEventListener('abort', onAbort);
      clock.clearTimeout(timer);
      settle(value);
    }
    // Ends the wait, or sets the one timer for the nearest deadline: each change can move it.
    function tick() {
      clock.clearTimeout(timer);
      if (session.access === 'private') return finish(reject, whenPrivate());
      const status = typedStatus();
      const ended = outcome(status);
      if (!ended) {
        const due = Math.min(startedAt + timeoutMs, activeAt() + quietFor(status), status.checkAt);
        timer = clock.setTimeout(tick, Math.max(1, Math.ceil(due - clock.now())));
        return;
      }
      const { commands, missed } = readCommands(log, status.commands);
      // The output of a line that ran nothing starts at its prompt, which is before `since`.
      finish(resolve, { ...ended, commands, finished: status.commands, untracked: ended.reason === 'untracked' ? status.untracked : null, missed: missed || since < log.start });
    }
    if (signal?.aborted) onAbort();
    else tick();
  });
}
