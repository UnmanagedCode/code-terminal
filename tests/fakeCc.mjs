// A small stand-in for code-conductor: `GET /api/projects` (and a project's worktrees), `GET /api/instances`,
// `GET /api/settings/models`, `POST /api/exec`, `POST /mcp/tools/send_prompt` and the `GET /api/terminal` and
// `/ws` WebSockets, scripted per test. Injected through `conductorUrl`.
import { execFile } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import { WebSocketServer } from 'ws';

const PLUGIN_PREFIX = '/plugins/code-terminal/';
// What a plugin backend passes `send_prompt`. cc refuses an argument its schema does not name, and a `plugin` that is
// no plugin id.
const SEND_ARGS = {
  sessionId: (v) => typeof v === 'string',
  text: (v) => typeof v === 'string',
  plugin: (v) => typeof v === 'string' && v.length <= 40 && /^[a-z][a-z0-9-]*$/.test(v),
};
const pluginPath = (url) => url.slice(PLUGIN_PREFIX.length - 1);

export async function startFakeCc({ projects = [], instances = [], exec, terminal } = {}) {
  const fake = {
    projects,
    // Rows of `GET /api/instances` (see `instanceRow`).
    instances,
    // Worktree rows per project name; one set to `{status, body}` is a refusal.
    worktrees: {},
    // While set, every REST request but `/api/exec` is answered with it: {status, body}.
    refuseAll: null,
    // `METHOD /path` of every REST request.
    requests: [],
    // Every `/api/terminal` upgrade: {headers, spec}.
    opens: [],
    // Every accepted terminal: {spec, ws, input: Buffer[], control: object[], closed}.
    terminals: [],
    execs: [],
    // `GET /api/settings/models`.
    models: { customModels: [], ollamaCloudModels: [] },
    // Every `send_prompt` body, refused and unanswered ones included.
    sends: [],
    // (body) → 'hang', or {status, body}, or a promise of either; default: delivered.
    send: (body) => ({ status: 200, body: { sessionId: body.sessionId, status: 'turn' } }),
    // Every open `/ws` socket, and the headers of every `/ws` upgrade.
    links: new Set(),
    linkOpens: [],
    // While set, `/plugins/code-terminal/*` goes to the plugin backend on this port, as cc's proxy sends it.
    pluginPort: null,
    // (spec, req) → {refuse: {status, body}} | undefined (accept), or a promise of it.
    terminal: terminal ?? (() => undefined),
    // (body) → Promise<{status, body}>; default: run argv for real.
    exec: exec ?? runForReal,
  };
  const waiters = [];
  // Tells every `/ws` client that the session list changed; `drop` cuts them off.
  fake.hint = () => { for (const ws of fake.links) ws.send(JSON.stringify({ t: 'instances' })); };
  fake.drop = () => { for (const ws of fake.links) ws.terminate(); };
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });

  const server = http.createServer(async (req, res) => {
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    fake.requests.push(`${req.method} ${req.url}`);
    if (req.url.startsWith('/plugins/')) {
      if (!fake.pluginPort || !req.url.startsWith(PLUGIN_PREFIX)) return send(404, { error: "unknown or disabled plugin 'code-terminal'" });
      const up = http.request({ host: '127.0.0.1', port: fake.pluginPort, method: req.method, path: pluginPath(req.url), headers: req.headers }, (r) => {
        res.writeHead(r.statusCode, r.headers);
        r.pipe(res);
      });
      up.on('error', () => send(502, { error: 'plugin upstream error' }));
      return req.pipe(up);
    }
    if (req.method === 'POST' && req.url === '/mcp/tools/send_prompt') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      fake.sends.push(body);
      const bad = Object.keys(body).find((k) => !SEND_ARGS[k]?.(body[k]));
      if (bad) return send(400, { ok: false, code: 'ARGS_INVALID', reason: `send_prompt takes no such '${bad}'` });
      const r = await fake.send(body);
      return r === 'hang' ? undefined : send(r.status, r.body);
    }
    if (fake.refuseAll && req.url !== '/api/exec') return send(fake.refuseAll.status, fake.refuseAll.body);
    if (req.method === 'GET' && req.url === '/api/settings/models') return send(200, fake.models);
    if (req.method === 'GET' && req.url === '/api/instances') return send(200, fake.instances);
    const wts = /^\/api\/projects\/([^/]+)\/worktrees$/.exec(req.url);
    if (req.method === 'GET' && wts) {
      const name = decodeURIComponent(wts[1]);
      if (!fake.projects.some((p) => p.name === name)) return send(404, { error: `project '${name}' not found`, code: 'PROJECT_UNKNOWN' });
      const rows = fake.worktrees[name] ?? [];
      return Array.isArray(rows) ? send(200, rows) : send(rows.status, rows.body);
    }
    if (req.method === 'GET' && req.url === '/api/projects') return send(200, fake.projects);
    const loc = /^\/api\/projects\/([^/]+)\/location$/.exec(req.url);
    if (req.method === 'GET' && loc) {
      const row = fake.projects.find((p) => p.name === decodeURIComponent(loc[1]));
      if (!row) return send(404, { error: `unknown project ${loc[1]}`, code: 'PROJECT_UNKNOWN' });
      return send(200, { name: row.name, system: row.system, remoteId: row.remoteId, path: row.path });
    }
    if (req.method === 'POST' && req.url === '/api/exec') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      fake.execs.push(body);
      const r = await fake.exec(body);
      return send(r.status, r.body);
    }
    send(404, { error: 'not found' });
  });

  server.on('upgrade', async (req, socket, head) => {
    socket.on('error', () => {});
    if (fake.pluginPort && req.url.startsWith(PLUGIN_PREFIX)) {
      const up = net.connect(fake.pluginPort, '127.0.0.1', () => {
        const headers = Array.from({ length: req.rawHeaders.length / 2 }, (_, i) => `${req.rawHeaders[2 * i]}: ${req.rawHeaders[2 * i + 1]}\r\n`);
        up.write(`${req.method} ${pluginPath(req.url)} HTTP/1.1\r\n${headers.join('')}\r\n`);
        up.write(head);
        up.pipe(socket).pipe(up);
      });
      up.on('error', () => socket.destroy());
      up.on('close', () => socket.destroy());
      socket.on('close', () => up.destroy());
      return;
    }
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/ws') {
      fake.linkOpens.push({ headers: req.headers });
      return wss.handleUpgrade(req, socket, head, (ws) => {
        fake.links.add(ws);
        ws.on('close', () => fake.links.delete(ws));
      });
    }
    const spec = JSON.parse(u.searchParams.get('spec') ?? 'null');
    fake.opens.push({ headers: req.headers, spec });
    const verdict = await fake.terminal(spec, req);
    if (verdict?.refuse) {
      const json = JSON.stringify(verdict.refuse.body);
      socket.end(`HTTP/1.1 ${verdict.refuse.status} ${http.STATUS_CODES[verdict.refuse.status]}\r\n`
        + `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(json)}\r\nConnection: close\r\n\r\n${json}`);
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const t = { spec, ws, input: [], control: [], closed: null };
      ws.on('message', (data, isBinary) => {
        if (isBinary) t.input.push(Buffer.from(data));
        else t.control.push(JSON.parse(data.toString('utf8')));
      });
      ws.on('close', (code) => { t.closed = code; });
      fake.terminals.push(t);
      for (const w of waiters.splice(0)) w(t);
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  fake.url = `http://127.0.0.1:${server.address().port}`;
  // The next terminal accepted from now on (or the latest if one is already waiting unclaimed).
  fake.nextTerminal = () => new Promise((r) => waiters.push(r));
  fake.close = async () => {
    for (const t of fake.terminals) t.ws.terminate();
    fake.drop();
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  };
  return fake;
}

// `POST /api/exec` run on this machine: argv form only, env overlaid, cwd = the process cwd.
export function runForReal(body) {
  return new Promise((resolve) => {
    execFile(body.argv[0], body.argv.slice(1), { env: { ...process.env, ...body.env } }, (err, stdout, stderr) => {
      resolve({ status: 200, body: { exitCode: err ? (err.code ?? 1) : 0, stdout, stderr, encoding: 'utf8' } });
    });
  });
}

export function projectRow(name, { system = 'local', remoteId = null, path = `/projects/${name}`, worktrees = [], workspace } = {}) {
  return { name, path, system, remoteId, worktrees, ...(workspace === undefined ? {} : { workspace }) };
}

// A live session as cc lists it. `worktree` is a worktree name, or null for the main checkout.
export function instanceRow(sessionId, project, worktree = null, { mode = 'default', status = 'turn', backend = 'claude', model = 'opus', ...rest } = {}) {
  return { id: `i-${sessionId}`, sessionId, project, mode, status, backend, model, rewriteBlocksPrompts: false, ...rest, worktree: worktree === null ? null : { worktreeName: worktree, branch: worktree } };
}
