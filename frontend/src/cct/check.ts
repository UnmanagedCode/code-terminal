// Whether cct can use the address this page was reached at. cct sends no cookie and no login,
// so the page asks as it would: what a login guards then refuses the page too.
import type { SessionInfo } from '../api';
import { defaultEndpoint, refusedAddress, type Address, type Refusal } from './address';

export const CHECK_TIMEOUT_MS = 10_000;

export type Verdict =
  | { kind: Refusal | 'login' }
  // `explicit`: the commands have to name the endpoint.
  | { kind: 'usable'; sessions: SessionInfo[]; explicit: boolean }
  | { kind: 'unsure'; reason: string };

// A request a login stands in the way of.
class Login extends Error {}

async function ask(url: string, signal: AbortSignal): Promise<Response> {
  const res = await fetch(url, { credentials: 'omit', redirect: 'manual', cache: 'no-store', signal });
  if (res.type === 'opaqueredirect' || res.status === 401 || res.status === 403) throw new Login();
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return res;
}

async function listShells(signal: AbortSignal): Promise<SessionInfo[]> {
  const res = await ask('api/sessions', signal);
  const sessions = ((await res.json().catch(() => null)) as { sessions?: unknown } | null)?.sessions;
  if (!Array.isArray(sessions)) throw new Error('api/sessions did not answer with a list of shells');
  return sessions as SessionInfo[];
}

export async function checkAddress({ endpoint }: Address, signal: AbortSignal): Promise<Verdict> {
  const refused = refusedAddress(endpoint);
  if (refused) return { kind: refused };
  const both = AbortSignal.any([signal, AbortSignal.timeout(CHECK_TIMEOUT_MS)]);
  const [sessions, source] = await Promise.allSettled([listShells(both), ask('cct.py', both).then((r) => r.text())]);
  const failures = [sessions, source].flatMap((r) => (r.status === 'rejected' ? [r.reason as unknown] : []));
  if (failures.some((e) => e instanceof Login)) return { kind: 'login' };
  if (sessions.status === 'fulfilled' && source.status === 'fulfilled') {
    // A default that cannot be read gives `--endpoint`, which works with any.
    return { kind: 'usable', sessions: sessions.value, explicit: defaultEndpoint(source.value) !== endpoint };
  }
  const [error] = failures;
  if (error instanceof DOMException && error.name === 'TimeoutError') return { kind: 'unsure', reason: `no answer within ${CHECK_TIMEOUT_MS / 1000} seconds` };
  return { kind: 'unsure', reason: error instanceof Error ? error.message : String(error) };
}
