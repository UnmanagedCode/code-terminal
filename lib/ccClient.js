// cc's REST and terminal endpoints as the plugin backend uses them, every call
// bounded by a deadline and a byte cap (docs/protocol.md → What the backend sends cc).
import WebSocket from 'ws';
import manifest from '../conductor.plugin.json' with { type: 'json' };
import { Refusal } from './refusal.js';

export const REFUSAL_BODY_MAX_BYTES = 64 * 1024;
const RESPONSE_MAX_BYTES = 8 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
// Every tool call starts with this lookup, and a wait must still fit in cc's deadline for the call.
export const LOOKUP_TIMEOUT_MS = 10_000;
// Above cc's own deadline for starting a terminal, so cc's refusal arrives first.
const OPEN_TIMEOUT_MS = 45_000;
const SEND_TIMEOUT_MS = 10_000;
// The errors after which a request may have reached cc all the same.
const UNKNOWN_OUTCOME = new Set(['HOST_TIMEOUT', 'HOST_UNREACHABLE', 'HOST_BAD_RESPONSE']);

const unreachable = (what, e) => new Refusal(502, 'HOST_UNREACHABLE', `${what}: code-conductor is unreachable (${e.message})`);

function parseRefusal(status, text, what) {
  let body = null;
  try { body = JSON.parse(text); } catch { /* not JSON */ }
  const error = typeof body?.error === 'string' ? body.error : `${what}: code-conductor answered ${status}`;
  return new Refusal(status, typeof body?.code === 'string' ? body.code : null, error.slice(0, REFUSAL_BODY_MAX_BYTES));
}

async function readCapped(stream, max) {
  const chunks = [];
  let n = 0;
  for await (const c of stream) {
    n += c.length;
    if (n > max) { chunks.push(c.subarray(0, c.length - (n - max))); break; }
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createCcClient(baseUrl, { openTimeoutMs = OPEN_TIMEOUT_MS, requestTimeoutMs = REQUEST_TIMEOUT_MS, lookupTimeoutMs = LOOKUP_TIMEOUT_MS, sendTimeoutMs = SEND_TIMEOUT_MS } = {}) {
  async function call(method, path, body, timeoutMs = requestTimeoutMs) {
    const what = `${method} ${path}`;
    let res;
    try {
      res = await fetch(new URL(path, baseUrl), {
        method,
        signal: AbortSignal.timeout(timeoutMs),
        ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
      });
    } catch (e) {
      if (e.name === 'TimeoutError') throw new Refusal(504, 'HOST_TIMEOUT', `${what}: code-conductor did not answer in ${timeoutMs} ms`);
      throw unreachable(what, e);
    }
    const text = await readCapped(res.body ?? [], RESPONSE_MAX_BYTES);
    if (!res.ok) throw parseRefusal(res.status, text, what);
    try { return JSON.parse(text); } catch { throw new Refusal(502, 'HOST_BAD_RESPONSE', `${what}: code-conductor's answer is not JSON`); }
  }

  return {
    listProjects: () => call('GET', '/api/projects'),
    // `{name, system, remoteId, path}`: placement without the git work listProjects does.
    projectLocation: (name) => call('GET', `/api/projects/${encodeURIComponent(name)}/location`),
    // Every session cc runs, from its memory: `{sessionId, project, worktree, mode, status, …}`.
    listInstances: () => call('GET', '/api/instances', undefined, lookupTimeoutMs),
    // `{worktreeName, createdAt, …}` per worktree of a project.
    listWorktrees: (project) => call('GET', `/api/projects/${encodeURIComponent(project)}/worktrees`),
    exec: (body) => call('POST', '/api/exec', body),
    // `{customModels, ollamaCloudModels, …}`: which models take a message mid-turn.
    modelSettings: () => call('GET', '/api/settings/models', undefined, lookupTimeoutMs),

    // Sends a session a message as this plugin's own. Refused: a Refusal `SEND_REFUSED`; any other error
    // leaves open whether the message arrived.
    async sendAsPlugin(sessionId, text) {
      let answer;
      try {
        answer = await call('POST', '/mcp/tools/send_prompt', { sessionId, text, plugin: manifest.id }, sendTimeoutMs);
      } catch (e) {
        if (UNKNOWN_OUTCOME.has(e.code)) throw e;
        throw new Refusal(e.status, 'SEND_REFUSED', e.error);
      }
      // A refusal of the tool itself is a 200 that names a code.
      if (answer?.ok === false || answer?.code !== undefined || answer?.error !== undefined) {
        throw new Refusal(409, 'SEND_REFUSED', String(answer.reason ?? answer.error ?? answer.code));
      }
    },

    // An open terminal (a `ws` socket, binary as Buffers), or a Refusal. It comes paused: cc may send output with the
    // upgrade response, which would be emitted before the caller could listen. Listen, then `resume()`.
    // No `origin` option: cc refuses any request that carries one.
    openTerminal(spec) {
      const url = new URL('/api/terminal', baseUrl);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      url.searchParams.set('spec', JSON.stringify(spec));
      return new Promise((resolve, reject) => {
        const ws = new WebSocket(url, { perMessageDeflate: false, maxPayload: RESPONSE_MAX_BYTES });
        ws.binaryType = 'nodebuffer';
        let settled = false;
        const settle = (fn, v) => { if (!settled) { settled = true; clearTimeout(timer); fn(v); } };
        const timer = setTimeout(() => {
          ws.terminate();
          settle(reject, new Refusal(504, 'HOST_TIMEOUT', `terminal: code-conductor did not open the terminal in ${openTimeoutMs} ms`));
        }, openTimeoutMs);
        ws.once('unexpected-response', (_req, res) => {
          readCapped(res, REFUSAL_BODY_MAX_BYTES)
            .then((text) => settle(reject, parseRefusal(res.statusCode, text, 'terminal')),
              (e) => settle(reject, unreachable('terminal', e)))
            .finally(() => ws.terminate());
        });
        ws.once('open', () => { ws.pause(); settle(resolve, ws); });
        ws.on('error', (e) => settle(reject, unreachable('terminal', e)));
      });
    },
  };
}
