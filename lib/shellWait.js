// Waits until a typed command finished, or a shell prints a text, goes quiet or ends
// (docs/agent-shells.md → Waiting).
export const REAL_CLOCK = { now: () => performance.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t) };

// Resolves `{reason, match, commands, untracked, output, position, missed}`; rejects when `signal`
// aborts, or with `whenPrivate()` once the user makes the shell private.
// `since`: where the output looked at starts. `callPosition`, `calledAt`: the
// output's end and the time, on `clock`, when the call came in. `typed`: the
// tracker's record of the input whose commands to wait for, or null.
export function waitForShell({ session, texts, quietMs, timeoutMs, since, callPosition, calledAt, typed = null, signal, whenPrivate, clock }) {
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

  function outcome({ done, untracked }) {
    const match = findText();
    if (match) return { reason: 'text', match };
    if (done) return { reason: 'command', match: null };
    if (session.state.kind !== 'running') return { reason: 'exit', match: null };
    if (untracked) return { reason: 'untracked', match: null };
    if (quietMs !== null && clock.now() - activeAt() >= quietMs) return { reason: 'quiet', match: null };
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
        const due = Math.min(startedAt + timeoutMs, quietMs === null ? Infinity : activeAt() + quietMs, status.checkAt);
        timer = clock.setTimeout(tick, Math.max(1, Math.ceil(due - clock.now())));
        return;
      }
      const read = status.commands.map(({ from, to }) => log.read(from, to));
      const commands = status.commands.map(({ exitCode }, i) => ({ exitCode, output: read[i].text }));
      const { text: output, missed: missedSince } = log.read(since);
      // The output of a line that ran nothing starts at its prompt, which is before `since`.
      const missed = missedSince || read.some((r) => r.missed);
      finish(resolve, { ...ended, commands, untracked: ended.reason === 'untracked' ? status.untracked : null, output, position: log.end, missed });
    }
    if (signal?.aborted) onAbort();
    else tick();
  });
}
