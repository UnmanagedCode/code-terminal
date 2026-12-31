// `client/cct.py` as a user runs it: in a real pty, with an xterm as the user's
// terminal, against the plugin behind a fake cc. TEST_PYTHON picks the interpreter.
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import xtermHeadless from '@xterm/headless';
import { toolHarness, until } from './helpers.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const CLIENT = path.join(here, '..', 'client', 'cct.py');
const BRIDGE = path.join(here, 'fixtures', 'ptyBridge.py');
// -I and -S: nothing but the standard library is on the path.
export const PYTHON = [process.env.TEST_PYTHON ?? 'python3', '-I', '-S'];
export const DETACH = '\x1d';

const envOf = (extra) => ({ PATH: process.env.PATH, TERM: 'xterm-256color', LANG: 'C.UTF-8', ...extra });

export const newTerminal = (cols = 80, rows = 24) => new xtermHeadless.Terminal({ cols, rows, scrollback: 10_000, cursorBlink: true, allowProposedApi: true });

// Starts the client with some of its constants changed, so that no test waits out a deadline or races one.
// `dial`: {from: [host, port], to}: the one address it may connect to, and the local port that is reached instead.
const CHANGED = `import json, runpy, socket, sys
constants, dial = json.loads(sys.argv[1])
sys.argv = sys.argv[2:]
if dial:
    connect = socket.create_connection
    def redirected(address, *rest):
        assert list(address) == dial['from'], address
        return connect(('127.0.0.1', dial['to']), *rest)
    socket.create_connection = redirected
main = runpy.run_path(sys.argv[0])['main']
main.__globals__.update(constants)
sys.exit(main())`;
const startOf = (client, constants, dial) => [...PYTHON, ...(constants || dial ? ['-c', CHANGED, JSON.stringify([constants ?? {}, dial ?? null])] : []), client];

// Runs the client without a terminal.
export function runCct(args, { env = {}, client = CLIENT, constants, dial } = {}) {
  return new Promise((resolve) => {
    const [python, ...start] = startOf(client, constants, dial);
    const proc = spawn(python, [...start, ...args], { env: envOf(env), stdio: ['ignore', 'pipe', 'pipe'] });
    const out = { stdout: '', stderr: '' };
    for (const name of ['stdout', 'stderr']) proc[name].on('data', (d) => { out[name] += d; });
    proc.on('close', (code) => resolve({ code, ...out }));
  });
}

// Runs `command` on a pty of its own, with `env` as its whole environment, and collects what the terminal gets.
export function openPty(command, { env = {}, cwd, cols = 80, rows = 24 } = {}) {
  const term = newTerminal(cols, rows);
  const proc = spawn('python3', ['-I', BRIDGE, String(cols), String(rows), ...command], { cwd, env: envOf(env), stdio: ['pipe', 'pipe', 'inherit'] });
  const chunks = [];
  let size = 0;
  let joined = '';
  const t = {
    term, proc,
    // Every byte the terminal got, as latin1.
    get raw() {
      if (chunks.length) joined += Buffer.concat(chunks.splice(0)).toString('latin1');
      return joined;
    },
    get size() { return size; },
    // What the terminal itself sent: its replies to queries.
    replies: '',
    type: (data) => proc.stdin.write(data),
    shows: (text, ms = 10_000) => until(() => t.raw.includes(Buffer.from(text).toString('latin1')), ms, `${JSON.stringify(text)} in ${JSON.stringify(t.raw.slice(-1500))}`),
    drawn: () => new Promise((r) => { term.write('', r); }),
    text: () => Array.from({ length: term.buffer.active.length }, (_, y) => term.buffer.active.getLine(y).translateToString(true)).join('\n'),
    close: () => { proc.stdin.end(); },
  };
  proc.stdin.on('error', () => {}); // The program ended first.
  proc.stdout.on('data', (d) => { chunks.push(d); size += d.length; term.write(d); });
  term.onData((d) => { t.replies += d; proc.stdin.write(d); });
  return t;
}

// What the user's shell runs: the client between two looks at the terminal's settings.
const SCRIPT = 'tty; stty -g; sh -c \'echo "pid $$"; exec "$@"\' sh "$@"; echo "status $?"; stty -g';

// Runs the client in a terminal of its own; `after` is a command the user's shell runs next.
export function openCct(args, { env, constants, after = '', cols, rows } = {}) {
  const t = openPty(['sh', '-c', `${SCRIPT}\n${after}`, 'sh', ...startOf(CLIENT, constants), ...args], { env, cols, rows });
  return Object.defineProperties(t, {
    tty: { get: () => /^(\S+)\r\n/.exec(t.raw)[1] },
    pid: { get: () => Number(/pid (\d+)/.exec(t.raw)?.[1]) },
    // Resolves once the client ended: its exit code, and whether the terminal's settings are as before.
    ended: {
      value: async (ms = 10_000) => {
        const m = await until(() => /status (\d+)\r\n(\S+)\r\n/.exec(t.raw), ms, `the end of cct in ${JSON.stringify(t.raw.slice(-1500))}`);
        await t.drawn();
        return { code: Number(m[1]), sameSettings: m[2] === /^\S+\r\n(\S+)\r\n/.exec(t.raw)[1] };
      },
    },
  });
}

// The plugin behind a fake cc that proxies to it, and clients attached to its shells.
export async function cctHarness(opts) {
  const h = await toolHarness(opts);
  h.fake.pluginPort = h.plugin.port;
  const clients = [];
  const relays = [];
  // Opens take turns: the fake cc gives its next terminal to everyone who waits for one.
  const { openAsUser } = h;
  let last = Promise.resolve();
  h.openAsUser = (...args) => {
    const opened = last.then(() => openAsUser(...args));
    last = opened.catch(() => {});
    return opened;
  };
  return Object.assign(h, {
    endpoint: h.fake.url,
    open: (args, o) => {
      const t = openCct([args[0], '--endpoint', h.endpoint, ...args.slice(1)], o);
      clients.push(t);
      return t;
    },
    // A new shell with a client attached to it: {shell, term, t}. `before` was printed first.
    async attached({ before = '', args = [], access, ...o } = {}) {
      const s = await h.openAsUser('alpha', null, access);
      if (before) s.term.ws.send(Buffer.from(before));
      const t = h.open(['attach', s.shell, ...args], o);
      s.term.ws.send(Buffer.from('ready'));
      await t.shows('ready');
      return { ...s, t, print: (data) => s.term.ws.send(Buffer.from(data)) };
    },
    exit: (term, code = 0, signal = null) => term.ws.send(JSON.stringify({ type: 'exit', code, signal })),
    async relay(...args) {
      const r = await startRelay(new URL(h.fake.url).port, ...args);
      relays.push(r);
      return r;
    },
    closeAll: async () => {
      for (const t of clients) t.close();
      for (const r of relays) await r.close();
      await h.close();
    },
  });
}

// A TCP relay, as `ssh -L` is one.
export async function startRelay(target, { host = '127.0.0.1', port = 0 } = {}) {
  const sockets = new Set();
  const pairs = [];
  const server = net.createServer((a) => {
    const b = net.connect(target, '127.0.0.1');
    pairs.push([a, b]);
    for (const [x, y] of [[a, b], [b, a]]) {
      sockets.add(x);
      x.on('error', () => {});
      x.on('close', () => { sockets.delete(x); y.destroy(); });
      x.pipe(y);
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  // Passes `rate` bytes a second towards the target until `total` have passed, then all.
  const slow = (rate, total) => {
    const start = performance.now();
    for (const [from, to] of pairs) {
      let passed = 0;
      from.unpipe();
      from.on('readable', () => {}); // Read by hand from now on.
      const tick = setInterval(() => {
        // By the clock, not by ticks: those come late on a busy machine.
        const due = Math.floor((rate * (performance.now() - start)) / 1000) - passed;
        const data = from.read(Math.min(due, from.readableLength));
        if (data) { to.write(data); passed += data.length; }
        if (passed < total && !from.destroyed) return;
        clearInterval(tick);
        from.removeAllListeners('readable');
        from.pipe(to);
      }, 25);
    }
  };
  // Reads nothing more, but keeps the connections open.
  const stall = () => { for (const s of sockets) { s.unpipe(); s.pause(); } };
  const cut = () => { for (const s of sockets) s.destroy(); };
  return {
    url: `http://${host}:${server.address().port}`,
    cut,
    stall,
    slow,
    close: () => { cut(); return new Promise((r) => { server.close(r); }); },
  };
}
