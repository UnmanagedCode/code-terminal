// Shared test plumbing: a plugin backend wired to a fake cc, and raw HTTP/upgrade
// requests with full control over Host and Origin.
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { createServer } from '../server.js';
import { instanceRow, projectRow, startFakeCc } from './fakeCc.mjs';

// A Host/Origin pair as cc's proxy delivers it (cc's own port, never the backend's).
export const CC_HOST = 'cc.test:3999';
export const CC_ORIGIN = `http://${CC_HOST}`;

export function tmpDir(prefix = 'code-terminal-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export const quietLog = { log() {}, warn() {}, error() {} };

export async function startPlugin({ fake, dataDir = tmpDir(), distDir = tmpDir(), ...rest } = {}) {
  const server = createServer({ distDir, conductorUrl: fake?.url ?? null, dataDir: fake ? dataDir : null, log: quietLog, ...rest });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return {
    server, port, dataDir,
    async close() {
      server.closeAllConnections?.();
      await server.shutdown?.();
      await new Promise((r) => server.close(r));
    },
  };
}

// One HTTP request; `headers` may set Host and Origin freely.
export function request(port, { method = 'GET', path: p = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers, setHost: !('host' in headers) }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

// A JSON mutation as the plugin page sends it through cc's proxy.
export function api(port, method, p, body) {
  return request(port, {
    method, path: p, body,
    headers: { host: CC_HOST, origin: CC_ORIGIN, ...(method !== 'GET' ? { 'content-type': 'application/json' } : {}) },
  });
}

// One tool call exactly as cc's MCP bridge sends it; resolves the 200 body.
export async function callTool(port, sessionId, tool, args = {}, { format = 'json', signal } = {}) {
  const res = await fetch(`http://127.0.0.1:${port}/api/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tool, arguments: args, caller: { sessionId, project: null }, format }),
    signal,
  });
  if (res.status !== 200) throw new Error(`tool call → ${res.status}: ${await res.text()}`);
  return res.json();
}

// A plugin on a fake cc with projects alpha (worktree feat) and beta, and sessions running there.
// `argv`: the program in every spec, as bash and zsh have one; without it a shell reports no commands.
// `use(session, tool, args)` resolves the tool's data, or its refusal as `{error, code, details?}`.
export async function toolHarness({ log = quietLog, argv, observedMaxChars } = {}) {
  const fake = await startFakeCc({
    projects: [projectRow('alpha'), projectRow('beta')],
    instances: [
      instanceRow('main', 'alpha'), instanceRow('feat', 'alpha', 'feat'), instanceRow('other', 'beta'),
      instanceRow('boss', '.conduct'), instanceRow('planner', 'alpha', null, { mode: 'plan' }),
    ],
  });
  fake.worktrees.alpha = [{ worktreeName: 'feat', createdAt: '2026-01-01T00:00:00.000Z' }];
  const shellLaunch = { specFor: async ({ project, worktree, cols, rows }) => ({ project, worktree, cols, rows, ...(argv ? { argv } : {}) }) };
  const plugin = await startPlugin({ fake, shellLaunch, log, observedMaxChars });
  const use = async (session, tool, args, opts) => {
    const body = await callTool(plugin.port, session, tool, args, opts);
    return body.structured ?? body;
  };
  const openAs = async (session, args = {}) => {
    const accepted = fake.nextTerminal();
    const row = await use(session, 'open_shell', { name: 'work', ...args });
    if (row.code) throw new Error(`open_shell refused: ${row.code}`);
    return { ...row, term: await accepted };
  };
  // A shell the user opened from the page.
  const openAsUser = async (project = 'alpha', worktree = null, access = 'private') => {
    const accepted = fake.nextTerminal();
    const { id } = (await api(plugin.port, 'POST', '/api/sessions', { project, worktree, cols: 80, rows: 24 })).json;
    if (access !== 'private') await api(plugin.port, 'PUT', `/api/sessions/${id}/access`, { access });
    return { shell: id, term: await accepted };
  };
  const setAccess = (id, access) => api(plugin.port, 'PUT', `/api/sessions/${id}/access`, { access });
  const rows = async () => (await api(plugin.port, 'GET', '/api/sessions')).json.sessions;
  // Prints from the program, and resolves once the backend has it.
  const print = async ({ shell, term }, text) => {
    const { position } = (await use('boss', 'list_shells')).shells.find((s) => s.shell === shell);
    term.ws.send(Buffer.from(text));
    if (position !== null) await until(async () => (await use('boss', 'list_shells')).shells.find((s) => s.shell === shell).position > position, 2000, 'the output');
  };
  const typed = (term) => Buffer.concat(term.input).toString('utf8');
  return {
    fake, plugin, use, openAs, openAsUser, setAccess, rows, print, typed,
    async close() {
      await plugin.close();
      await fake.close();
    },
  };
}

// A WebSocket upgrade with explicit headers; resolves {status} for a refusal or {status: 101, ws}.
// `onSocket(ws)` runs before the dial: a message can arrive together with the handshake.
export function upgrade(port, p, headers, onSocket = () => {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${p}`, { headers, perMessageDeflate: false });
    ws.binaryType = 'nodebuffer';
    onSocket(ws);
    ws.once('unexpected-response', (_req, res) => { resolve({ status: res.statusCode }); res.resume(); ws.terminate(); });
    ws.once('upgrade', () => { /* opened below */ });
    ws.once('open', () => resolve({ status: 101, ws }));
    ws.once('error', (e) => { if (!/Unexpected server response/.test(e.message)) reject(e); });
  });
}

// Attach a browser-side client to a session, collecting what arrives.
export async function attach(port, id, { cols = 80, rows = 24, connection, takeover = false, headers = { host: CC_HOST, origin: CC_ORIGIN } } = {}) {
  const client = { ws: null, status: 101, text: [], bytes: [], closed: null };
  const query = `cols=${cols}&rows=${rows}${connection === undefined ? '' : `&connection=${connection}`}${takeover ? '&takeover=1' : ''}`;
  const r = await upgrade(port, `/api/sessions/${id}/io?${query}`, headers, (ws) => {
    client.ws = ws;
    ws.on('message', (data, isBinary) => {
      if (isBinary) client.bytes.push(Buffer.from(data));
      else client.text.push(JSON.parse(data.toString('utf8')));
    });
    ws.on('close', (code) => { client.closed = code; });
  });
  if (r.status !== 101) return r;
  client.output = () => Buffer.concat(client.bytes).toString('utf8');
  return client;
}

// What a terminal shows: every cell with its colours and attributes, and the cursor.
export function cellsOf(term) {
  const b = term.buffer.active;
  const rows = [];
  for (let y = 0; y < b.length; y++) {
    const line = b.getLine(y);
    rows.push(Array.from({ length: term.cols }, (_, x) => {
      const c = line.getCell(x);
      return [
        c.getChars() || ' ', c.getWidth(), c.getFgColorMode(), c.getFgColor(), c.getBgColorMode(), c.getBgColor(),
        c.isBold(), c.isDim(), c.isItalic(), c.isUnderline(), c.isInverse(), c.isStrikethrough(),
      ].join();
    }));
  }
  return { rows, cursor: [b.cursorX, b.cursorY, b.baseY], buffer: b.type };
}

// A socket double with the `ws` surface Session uses. Send callbacks are held
// until `flush()`, so a test decides when bytes count as written.
export class StubSocket extends EventEmitter {
  constructor() {
    super();
    this.sent = [];
    this.pending = [];
    this.paused = false;
    this.closed = null;
    this.autoFlush = true;
  }
  send(data, opts, cb) {
    const binary = typeof opts === 'object' ? opts.binary !== false : true;
    this.sent.push({ data: Buffer.isBuffer(data) ? Buffer.from(data) : data, binary: binary && typeof data !== 'string' });
    if (cb) { if (this.autoFlush) queueMicrotask(cb); else this.pending.push(cb); }
  }
  flush() { for (const cb of this.pending.splice(0)) cb(); }
  pause() { this.paused = true; }
  resume() { this.paused = false; }
  close(code) { this.closed = code ?? 1000; this.emit('close', this.closed); }
  terminate() { this.close(1006); }
  binaryOut() { return Buffer.concat(this.sent.filter((s) => s.binary).map((s) => s.data)); }
  textOut() { return this.sent.filter((s) => !s.binary).map((s) => JSON.parse(s.data)); }
}

// The observer registry of a shell nobody observes, as the tools ask it.
export const noObservers = { observing: () => false, paused: () => false };

// What the page sends when the user presses a key, before the bytes.
export const KEY_MESSAGE = JSON.stringify({ type: 'key' });
// The user types `text` in the page attached through the stub `page`.
export function pressKeys(page, text) {
  page.emit('message', Buffer.from(KEY_MESSAGE), false);
  page.emit('message', Buffer.from(text), true);
}

// A clock whose timers fire only when the test advances it.
export function fakeClock() {
  let t = 0;
  const timers = new Map();
  let id = 0;
  return {
    now: () => t,
    setTimeout: (fn, ms) => { timers.set(++id, { fn, at: t + ms }); return id; },
    clearTimeout: (k) => timers.delete(k),
    pending: () => timers.size,
    advance(ms) {
      const end = t + ms;
      for (;;) {
        const due = [...timers].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        t = due[1].at;
        due[1].fn();
      }
      t = end;
    },
  };
}

// Lets a session's mirror parse and promises settle, however busy the machine;
// no time passes on a fake clock. A tool call flushes the mirror a few times on its way.
export async function turns(session) {
  for (let i = 0; i < 5; i++) {
    await session.flush();
    await new Promise((r) => setImmediate(r));
  }
}

// Poll `fn` until it returns truthy; fails after `ms`.
export async function until(fn, ms = 2000, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
