// Real bash and zsh for the tests, started as the plugin starts them: with
// `buildSpec` and this checkout's `shell/`, in a temp HOME, on a pty.
//
// zsh comes from PATH, or from the directory TEST_ZSH_ROOT that
// `harness/fetch-zsh.sh` filled. Without one its tests skip, or fail with REQUIRE_ZSH=1.
import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CommandTracker } from '../lib/commandTracker.js';
import { Session } from '../lib/session.js';
import { buildSpec } from '../lib/shellLaunch.js';
import { waitForShell } from '../lib/shellWait.js';
import { createTools } from '../lib/tools.js';
import { StubSocket, quietLog, tmpDir, until } from './helpers.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SHELL_DIR = path.join(here, '..', 'shell');
const BRIDGE = path.join(here, 'fixtures', 'ptyBridge.py');

export const which = (bin) => { try { return execFileSync('sh', ['-c', `command -v ${bin}`], { encoding: 'utf8' }).trim(); } catch { return ''; } };

const onlyDir = (dir) => path.join(dir, fs.readdirSync(dir)[0]);

// The zsh to test: `{path, zshenv}`, where `zshenv` has to come first in the
// user's .zshenv, because an unpacked zsh does not know where its parts are.
function findZsh() {
  const root = process.env.TEST_ZSH_ROOT;
  if (!root) return { path: which('zsh'), zshenv: '' };
  const bin = path.join(root, 'usr/bin/zsh');
  if (!fs.existsSync(bin)) throw new Error(`TEST_ZSH_ROOT holds no usr/bin/zsh: ${root}`);
  const lib = path.join(root, 'usr/lib');
  const modules = onlyDir(path.join(lib, fs.readdirSync(lib).find((d) => fs.existsSync(path.join(lib, d, 'zsh'))), 'zsh'));
  const functions = path.join(root, 'usr/share/zsh/functions');
  const fpath = [functions, ...fs.readdirSync(functions, { withFileTypes: true, recursive: true }).filter((e) => e.isDirectory()).map((e) => path.join(e.parentPath, e.name))];
  return { path: bin, zshenv: `module_path=('${modules}')\nfpath=(${fpath.map((d) => `'${d}'`).join(' ')})\n` };
}

const zsh = findZsh();
export const SHELLS = { bash: { path: which('bash'), zshenv: '' }, zsh };

if (process.env.REQUIRE_ZSH === '1' && !zsh.path) throw new Error('REQUIRE_ZSH=1 but there is no zsh: set TEST_ZSH_ROOT (harness/fetch-zsh.sh)');
// The `skip` option of a test that needs the shell `name`.
export const skipWithout = (name) => (SHELLS[name].path ? false : `${name} is not on PATH`);

// A HOME with the user's startup files `rc`, by name.
export function makeHome(name, rc = {}) {
  const home = tmpDir('code-terminal-home-');
  const files = { ...rc };
  if (name === 'zsh') files['.zshenv'] = SHELLS.zsh.zshenv + (files['.zshenv'] ?? '');
  for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(home, file), text);
  return home;
}

// The environment a shell gets, without the variables of its spec.
export const shellEnv = (home, extra = {}) => ({ PATH: process.env.PATH, HOME: home, TERM: 'xterm-256color', LANG: 'C.UTF-8', ...extra });

// Argv and env of the shell at `shellPath` as the plugin starts it.
export function launchOf(shellPath, home, extra = {}) {
  fs.mkdirSync(path.join(home, 'history'), { recursive: true });
  const spec = buildSpec({ shell: shellPath, base: home, dir: SHELL_DIR, project: 'p', worktree: null, cols: 80, rows: 24 });
  return { argv: spec.argv, env: { ...shellEnv(home, extra), ...spec.env } };
}

// A program on a pty, with the surface `Session` uses of cc's terminal socket.
export class PtySocket extends EventEmitter {
  constructor({ argv, env, cols = 80, rows = 24 }) {
    super();
    this.proc = spawn('python3', ['-I', BRIDGE, String(cols), String(rows), ...argv], { env, cwd: env.HOME, stdio: ['pipe', 'pipe', 'inherit'] });
    this.proc.stdout.on('data', (d) => this.emit('message', d, true));
    this.proc.stdin.on('error', () => {}); // The program ended first.
    this.proc.on('close', (code) => {
      this.emit('message', Buffer.from(JSON.stringify({ type: 'exit', code, signal: null })), false);
      this.emit('close', 1000);
    });
  }
  send(data, opts, cb = () => {}) {
    if (typeof data !== 'string') this.proc.stdin.write(data);
    queueMicrotask(cb);
  }
  pause() { this.proc.stdout.pause(); }
  resume() { this.proc.stdout.resume(); }
  close() { this.proc.stdin.end(); }
}

const PROMPT = 'PR> ';
// Startup files that only set the prompt `openShell` waits for, then `more`.
export function promptRc(name, more = '') {
  return name === 'bash' ? { '.profile': `PS1='${PROMPT}'\n${more}` } : { '.zshrc': `PS1='${PROMPT}'\n${more}` };
}

// A real shell in the real `Session`, with an agent and an attached page to type into it.
// `s.skip(ms)` moves the session's clock ahead, so that input settles without a real delay.
// `still`: the tracker's clock moves by `s.skip` alone, so time ends no doubt however slow the machine is.
export async function openShell(name, { home = makeHome(name, promptRc(name)), shell = SHELLS[name].path, extra, launch = launchOf(shell, home, extra), lag = 0, ready = true, still = false } = {}) {
  let skipped = 0;
  const now = () => performance.now() + skipped;
  const clock = { now, setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t) };
  const upstream = lag ? new LaggingSocket(launch, lag) : new PtySocket(launch);
  const session = new Session({ id: 's', ordinal: 1, project: 'p', worktree: null, upstream, cols: 80, rows: 24, log: quietLog, openedBy: 'agent', reportsCommands: true, now });
  if (still) {
    const start = performance.now();
    session.commands = new CommandTracker({ reportsCommands: true, now: () => start + skipped, lastBreak: () => session.output.lastBreak });
  }
  const page = new StubSocket();
  session.attach(page, { repliesByBackend: true });
  const s = {
    session, page, home, raw: '',
    skip: (ms) => { skipped += ms; },
    // Both return where the output stood.
    agent: (text) => session.type(Buffer.from(text)),
    user: (text) => { page.emit('message', Buffer.from(text), true); return session.output.end; },
    // How a wait for the commands typed at `since` ends: [reason, untracked, [[exitCode, output], …]].
    async wait(since, { timeoutMs = 10_000 } = {}) {
      const r = await waitForShell({
        session, texts: [], quietMs: null, timeoutMs, since, callPosition: since, calledAt: now(),
        typed: session.commands.recordAt(since), whenPrivate: () => new Error('private'), clock,
      });
      return [r.reason, r.untracked, r.commands.map((c) => [c.exitCode, c.output])];
    },
    // Resolves once the shell printed `text` after `since`.
    shows: (text, since = 0) => until(() => session.output.read(since).text.includes(text), 10_000, `${JSON.stringify(text)} in ${JSON.stringify(session.output.read(since).text)}`),
    // Resolves once a prompt ends the output after `since`.
    prompt: (since = 0) => until(() => session.output.end > since && session.output.read(since).text.endsWith(PROMPT), 10_000, `a prompt in ${JSON.stringify(session.output.read(since).text)}`),
    close: () => session.kill(),
  };
  upstream.on('message', (data, isBinary) => { if (isBinary) s.raw += data.toString('utf8'); });
  if (ready) await s.prompt();
  return s;
}

// The tools on such a shell: `use(tool, args)` calls one, on its shell.
export async function openTools(name, opts) {
  const s = await openShell(name, opts);
  const tools = createTools({ manager: { get: () => s.session }, callers: async () => ({ conductor: true, planMode: false }) });
  return { ...s, use: (tool, args) => tools.call(tool, { shell: 's', ...args }, 'main') };
}

// The same with a delay each way.
class LaggingSocket extends EventEmitter {
  constructor(launch, lag) {
    super();
    this.inner = new PtySocket(launch);
    this.lag = lag;
    for (const event of ['message', 'close']) this.inner.on(event, (...args) => setTimeout(() => this.emit(event, ...args), lag));
  }
  send(data, opts, cb) { setTimeout(() => this.inner.send(data, opts, cb), this.lag); }
  pause() { this.inner.pause(); }
  resume() { this.inner.resume(); }
  close() { this.inner.close(); }
}
