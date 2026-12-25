import { useCallback, useEffect, useRef, useState } from 'react';
import * as api from '../api';
import type { SessionInfo } from '../api';
import { moment } from '../moment';
import type { AccessLevel } from '../../../shared/terminal.js';

const SESSIONS_POLL_MS = 3000;
// How long a change of a shell's access level, and the listing after it, may take.
const ACCESS_TIMEOUT_MS = 5000;

// The backend's sessions, polled while `enabled`. Sessions this page killed are
// kept out of the list even when a listing fetched before the kill landed still
// carries them.
export function useSessions(enabled: boolean) {
  // `at`: when the request for this listing started; 0 before the first.
  const [{ sessions, at }, setListing] = useState<{ sessions: SessionInfo[]; at: number }>({ sessions: [], at: 0 });
  const killed = useRef(new Set<string>());
  const accepted = useRef(0);
  // Settles when the listing did; a failed one leaves the list as it is. A listing
  // older than the newest accepted one is ignored: a slow one brings nothing back.
  const refresh = useCallback(async (signal?: AbortSignal): Promise<void> => {
    const started = moment();
    const list = await api.listSessions(signal).catch(() => null);
    if (!list || started < accepted.current) return;
    accepted.current = started;
    setListing({ sessions: list.filter((s) => !killed.current.has(s.id)), at: started });
  }, []);

  useEffect(() => {
    if (!enabled) return;
    void refresh();
    const poll = setInterval(() => void refresh(), SESSIONS_POLL_MS);
    return () => clearInterval(poll);
  }, [enabled, refresh]);

  // Drops sessions from the list at once (their shells are known to be dead).
  const markKilled = useCallback((ids: string[]) => {
    for (const id of ids) killed.current.add(id);
    setListing((l) => ({ ...l, sessions: l.sessions.filter((s) => !killed.current.has(s.id)) }));
  }, []);

  // Drops a session from the list at once, then refreshes once the backend has
  // answered the kill. A kill that failed (anything but 404, which means the
  // session is already gone) leaves the shell running, so it is listed again.
  const kill = useCallback((sessionId: string) => {
    markKilled([sessionId]);
    api.killSession(sessionId).catch((e: unknown) => {
      if (!(e instanceof api.ApiError && e.status === 404)) killed.current.delete(sessionId);
    }).finally(() => void refresh());
  }, [markKilled, refresh]);

  // Changes what agents may do with a shell; resolves once the backend confirmed it and the
  // list was fetched again, with whether it now holds a listing started after that. Rejects, and changes nothing here, when the backend did not confirm.
  const setAccess = useCallback(async (id: string, level: AccessLevel): Promise<boolean> => {
    const signal = AbortSignal.timeout(ACCESS_TIMEOUT_MS);
    await api.putAccess(id, level, signal);
    const answered = moment();
    await refresh(signal);
    return accepted.current > answered;
  }, [refresh]);

  const isKilled = useCallback((id: string) => killed.current.has(id), []);
  return { sessions, listedAt: at, refresh, setAccess, kill, markKilled, isKilled };
}
