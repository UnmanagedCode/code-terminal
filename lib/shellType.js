// Types a sequence of steps into a shell, waits until it settles, and tells what
// came of it (docs/agent-shells.md → Typing in steps).
import { keyBytes } from './keys.js';
import { shown } from './shellShown.js';
import { readCommands, waitForShell } from './shellWait.js';

// Silence before the next step. Longer than programs wait for the rest of a key
// that starts with Escape, so an Escape at the end of a step stays one.
export const STEP_QUIET_MS = 150;
// How much longer the next step waits for a shell that never falls silent.
export const STEP_BUSY_MS = 1000;
// Silence that counts as settled after the last step: while its command runs and has drawn no screen, and otherwise.
export const QUIET_RUNNING_MS = 2000;
export const QUIET_SETTLED_MS = 500;

// `steps`: [{text, keys, quietMs}], each sent as one write. `admit()` throws when
// nothing may be typed; `whenPrivate(sent)` is the refusal once the user makes the
// shell private after `sent` steps. A sequence stops, and says why, as soon as the
// user or another agent types, or typing is no longer allowed.
export async function typeSteps({ session, steps, timeoutMs, admit, whenPrivate, signal, clock }) {
  const log = session.output;
  const startedAt = clock.now();
  const timeLeft = () => startedAt + timeoutMs - clock.now();
  const refusal = () => whenPrivate(sent);
  let sent = 0;
  let reason = null;
  // Where the first and the last step were sent, and when the last was.
  let from;
  let lastAt;
  let sentAt;
  // The session's counters at the first send and after the last one.
  let userKeys;
  let agentInputs;
  // The tracker's records of the steps that pressed Enter; `typed`: the last step's, or null.
  const records = [];
  let typed = null;

  function whyStop() {
    if (session.state.kind !== 'running') return 'exit';
    if (session.access !== 'type') return 'access';
    if (session.userKeys !== userKeys) return 'user-typed';
    if (session.agentInputs !== agentInputs) return 'other-input';
    return timeLeft() <= 0 ? 'timeout' : null;
  }

  for (const step of steps) {
    const quietMs = steps[sent - 1]?.quietMs ?? STEP_QUIET_MS;
    for (;;) {
      if (sent > 0) {
        const busyLeft = sentAt + quietMs + STEP_BUSY_MS - clock.now();
        await waitForShell({
          session, quietMs, timeoutMs: Math.min(busyLeft, timeLeft()), since: lastAt, calledAt: sentAt,
          interrupted: () => whyStop() !== null, signal, whenPrivate: refusal, clock,
        });
      }
      // The mirror catches up first: a program leaving full screen, or changing its cursor keys, counts.
      await session.flush();
      signal?.throwIfAborted();
      // From here to the send nothing awaits, so no byte of the user's can come between.
      if (sent === 0) {
        admit();
        userKeys = session.userKeys;
        break;
      }
      if (session.access === 'private') throw refusal();
      reason = whyStop();
      // Output that came during the flush starts the silence again.
      const now = clock.now();
      if (reason || now - Math.max(sentAt, session.lastOutputAt) >= quietMs || now >= sentAt + quietMs + STEP_BUSY_MS) break;
    }
    if (reason) break;
    const bytes = step.text + step.keys.map((k) => keyBytes(k, session.appCursorKeys)).join('');
    lastAt = session.type(Buffer.from(bytes, 'utf8'));
    sentAt = clock.now();
    from ??= lastAt;
    agentInputs = session.agentInputs;
    sent++;
    typed = /[\r\n]/.test(bytes) ? session.commands.recordAt(lastAt) : null;
    if (typed) records.push(typed);
  }

  if (!reason) {
    const running = ({ done, untracked }) => typed !== null && !done && untracked === null && log.lastJump < typed.position;
    ({ reason } = await waitForShell({
      session, quietMs: (status) => steps.at(-1).quietMs ?? (running(status) ? QUIET_RUNNING_MS : QUIET_SETTLED_MS),
      timeoutMs: timeLeft(), since: lastAt, calledAt: sentAt, typed, untrackedEnds: false, signal, whenPrivate: refusal, clock,
    }));
  }
  const shows = await shown(session, { from });
  signal?.throwIfAborted();
  if (session.access === 'private') throw refusal();

  const statuses = records.map((r) => session.commands.status(r, { fullScreen: shows.fullScreen }));
  const { commands, missed } = readCommands(log, statuses.flatMap((s) => s.commands));
  const runningNow = records.find((_, i) => !statuses[i].done && statuses[i].untracked === null);
  return {
    sent, unsent: steps.length - sent, reason,
    running: runningNow !== undefined,
    commands,
    untracked: statuses.findLast((s) => s.untracked !== null)?.untracked ?? null,
    since: (runningNow ?? records.at(-1))?.position ?? lastAt,
    ...shows,
    missed: missed || from < log.start,
  };
}
