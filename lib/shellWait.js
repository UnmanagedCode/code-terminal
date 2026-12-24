// Waits until a shell prints a text, goes quiet or ends
// (docs/agent-shells.md → Waiting).
const REAL_CLOCK = { now: () => performance.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t) };

// Resolves `{reason, match, output, position, missed}`; rejects when `signal`
// aborts, or with `whenPrivate()` once the user makes the shell private.
// `since`: where the output looked at starts. `callPosition`: the output's end when the call came in.
export function waitForShell({ session, texts, quietMs, timeoutMs, since, callPosition, signal, whenPrivate, clock = REAL_CLOCK }) {
  const log = session.output;
  const overlap = Math.max(0, ...texts.map((t) => t.length - 1));
  const startedAt = clock.now();
  let activeAt = startedAt;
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

  function outcome() {
    const match = findText();
    if (match) return { reason: 'text', match };
    if (session.state.kind !== 'running') return { reason: 'exit', match: null };
    if (quietMs !== null && clock.now() - activeAt >= quietMs) return { reason: 'quiet', match: null };
    if (clock.now() - startedAt >= timeoutMs) return { reason: 'timeout', match: null };
    return null;
  }

  return new Promise((resolve, reject) => {
    const unsubscribe = session.onChange((what) => {
      if (what === 'output') activeAt = clock.now();
      check();
    });
    const onAbort = () => finish(reject, signal.reason);
    signal?.addEventListener('abort', onAbort);

    function finish(settle, value) {
      unsubscribe();
      signal?.removeEventListener('abort', onAbort);
      clock.clearTimeout(timer);
      settle(value);
    }
    // Returns whether the wait is over.
    function check() {
      if (session.access === 'private') { finish(reject, whenPrivate()); return true; }
      const done = outcome();
      if (!done) return false;
      const { text: output, missed } = log.read(since);
      finish(resolve, { ...done, output, position: log.end, missed });
      return true;
    }
    // One timer, for the nearer deadline. Output only moves the quiet one later, so it need not be reset.
    function tick() {
      if (check()) return;
      const now = clock.now();
      const left = Math.min(startedAt + timeoutMs - now, quietMs === null ? Infinity : activeAt + quietMs - now);
      timer = clock.setTimeout(tick, Math.max(1, Math.ceil(left)));
    }
    if (signal?.aborted) onAbort();
    else tick();
  });
}
