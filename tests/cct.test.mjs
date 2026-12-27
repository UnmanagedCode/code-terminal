// The command line of `client/cct.py`: its download, its commands, and how it finds cc.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { CLIENT, DETACH, PYTHON, cctHarness, openCct, runCct, startRelay } from './cctTerminal.mjs';
import { startFakeCc } from './fakeCc.mjs';
import { tmpDir, until } from './helpers.mjs';

const OPTS = { timeout: 60_000 };
let h;
before(async () => { h = await cctHarness(); });
after(async () => { await h.closeAll(); });

const listen = async (server) => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${server.address().port}`;
};
const closedPort = async () => {
  const server = net.createServer();
  const url = await listen(server);
  await new Promise((r) => server.close(r));
  return url;
};
const rowOf = async (id) => (await h.rows()).find((r) => r.id === id);

test('the client is downloaded through cc whole, and runs', OPTS, async () => {
  const file = path.join(tmpDir(), 'cct');
  await promisify(execFile)('curl', ['-fsSo', file, `${h.endpoint}/plugins/code-terminal/cct.py`]);
  assert.deepEqual(fs.readFileSync(file), fs.readFileSync(CLIENT));
  assert.equal((await runCct(['ls', '--endpoint', h.endpoint], { client: file })).code, 0);
});

test('the client is valid Python 3.9', OPTS, () => {
  execFileSync(PYTHON[0], ['-I', '-c', 'import ast, sys; ast.parse(open(sys.argv[1]).read(), feature_version=(3, 9))', CLIENT]);
});

// Invariant: every command goes to the endpoint it is given: the flag, else CCT_ENDPOINT.
for (const [how, where] of [
  ['--endpoint', (url) => ({ args: ['--endpoint', url], env: { CCT_ENDPOINT: 'http://127.0.0.1:1' } })],
  ['CCT_ENDPOINT', (url) => ({ args: [], env: { CCT_ENDPOINT: url } })],
  ['a relay on another port', (_url, relay) => ({ args: ['--endpoint', relay], env: {} })],
]) {
  test(`every command works with ${how}`, OPTS, async () => {
    const { args, env } = where(h.endpoint, (await h.relay()).url);
    const run = (...a) => runCct([a[0], ...args, ...a.slice(1)], { env });
    const accepted = h.fake.nextTerminal();
    const t = openCct(['open', ...args, 'alpha', 'feat'], { env, cols: 100, rows: 30 });
    try {
      const term = await accepted;
      await t.shows('\x1b[J');
      const { id } = (await h.rows()).at(-1);
      assert.deepEqual([term.spec.project, term.spec.worktree, term.spec.cols, term.spec.rows], ['alpha', 'feat', 100, 30]);
      term.ws.send(Buffer.from('\x1b]0;my title\x07'));
      await until(async () => (await rowOf(id)).title, 10_000, 'the title');
      assert.match((await run('ls')).stdout, new RegExp(`^${id} +alpha +feat +running +private +my title$`, 'm'));
      assert.deepEqual(await run('access', id, 'read'), { code: 0, stdout: '', stderr: '' });
      assert.equal((await rowOf(id)).access, 'read');
      t.type(DETACH);
      assert.equal((await t.ended()).code, 0);
      const again = openCct(['attach', ...args, id], { env });
      await again.shows('\x1b[J');
      again.type(DETACH);
      assert.equal((await again.ended()).code, 0);
      assert.deepEqual(await run('close', id), { code: 0, stdout: '', stderr: '' });
      assert.equal(await rowOf(id), undefined);
    } finally { t.close(); }
  });
}

test('the main checkout is the default, and ls shows it as -', OPTS, async () => {
  const t = h.open(['open', 'beta']);
  await t.shows('\x1b[J');
  const row = (await h.rows()).at(-1);
  assert.deepEqual([row.project, row.worktree], ['beta', null]);
  assert.match((await runCct(['ls', '--endpoint', h.endpoint])).stdout, new RegExp(`^${row.id} +beta +- +running`, 'm'));
});

test('without a flag and without CCT_ENDPOINT, the default endpoint is asked', OPTS, async () => {
  const { shell } = await h.openAsUser();
  const r = await runCct(['ls'], { constants: { DEFAULT_ENDPOINT: h.endpoint } });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`^${shell} `, 'm'));
});

test('--help, alone and of every command, names the default endpoint', OPTS, async () => {
  for (const command of ['ls', 'attach', 'open', 'access', 'close']) {
    assert.match((await runCct([command, '--help'])).stdout, /http:\/\/127\.0\.0\.1:8787/, command);
  }
  const { stdout } = await runCct(['--help']);
  for (const word of ['--endpoint', 'CCT_ENDPOINT', 'http://127.0.0.1:8787']) assert.ok(stdout.includes(word), stdout);
});

test('wrong usage ends with 2, and attach and open without a terminal ask cc nothing', OPTS, async () => {
  const before = h.fake.requests.length;
  for (const args of [[], ['nonsense'], ['attach'], ['attach', 'x'], ['open', 'alpha'], ['attach', 'x', '--detach-key', 'ctrl-['], ['attach', 'x', '--detach-key', 'q']]) {
    const r = await runCct(args, { env: { CCT_ENDPOINT: h.endpoint } });
    assert.deepEqual([r.code, r.stdout], [2, ''], args.join(' '));
  }
  assert.equal(h.fake.requests.length, before);
});

test("the backend's and cc's refusals are shown as they are", OPTS, async () => {
  const { shell } = await h.openAsUser();
  for (const [args, text] of [
    [['access', shell, 'nonsense'], 'access must be one of: private, read, type'],
    [['access', '00000000', 'read'], 'no shell 00000000; cct ls lists them'],
    [['close', '00000000'], 'no shell 00000000; cct ls lists them'],
  ]) {
    const r = await runCct([args[0], '--endpoint', h.endpoint, ...args.slice(1)]);
    assert.deepEqual([r.code, r.stderr], [255, `cct: ${h.endpoint}: ${text}\n`]);
  }
  for (const [args, text] of [[['attach', '00000000'], 'no shell 00000000; cct ls lists them'], [['open', 'nowhere'], 'unknown project nowhere']]) {
    const t = h.open(args);
    const end = await t.ended();
    assert.deepEqual(end, { code: 255, sameSettings: true });
    assert.ok(t.raw.includes(`cct: ${h.endpoint}: ${text}\r\n`), t.raw);
  }
});

// Invariant: open tells of a shell only when the attach failed and, for all it can know, left one behind.
for (const [what, listings, named] of [['is still there', [true, true], true], ['is gone by then', [true, false], false], ['was gone at once', [false, false], false]]) {
  test(`open, when the attach fails and the shell ${what}, ${named ? 'names it' : 'does not speak of it'}`, OPTS, async () => {
    const left = [...listings];
    // Answers an upgrade as any other request, which refuses it.
    const server = http.createServer((req, res) => {
      if (req.method === 'POST') res.end('{"id": "s1"}');
      else res.end(JSON.stringify({ sessions: req.url.endsWith('/sessions') && left.shift() ? [{ id: 's1' }] : [] }));
    });
    const t = openCct(['open', '--endpoint', await listen(server), 'alpha']);
    try {
      assert.equal((await t.ended()).code, 255);
      assert.equal(t.raw.includes('(opened shell s1)'), named, t.raw);
      assert.deepEqual(left, []);
    } finally { t.close(); server.closeAllConnections(); server.close(); }
  });
}
// Also: `open` attaches without a takeover.
test('open, when cc goes away right after opening, gives the first error and the shell', OPTS, async () => {
  let answers = 0;
  const attaches = [];
  const server = http.createServer((req, res) => {
    if (req.method === 'POST') res.end('{"id": "s1"}');
    else if (answers++ === 0) res.end('{"sessions": [{"id": "s1"}]}'); // Then the attach is refused.
    else if (req.url.includes('/io?')) { attaches.push(req.url); res.statusCode = 502; res.end(); }
    else req.socket.destroy();
  });
  const t = openCct(['open', '--endpoint', await listen(server), 'alpha']);
  try {
    assert.equal((await t.ended()).code, 255);
    assert.match(t.raw, /refused to attach: HTTP\/1\.1 502 [^\r]*\(opened shell s1\)\r\n/);
    assert.equal(answers, 3);
    assert.equal(attaches.length, 1);
    assert.ok(!attaches[0].includes('takeover'), attaches[0]);
  } finally { t.close(); server.closeAllConnections(); server.close(); }
});
test('open does not speak of a shell that was closed later', OPTS, async () => {
  const t = h.open(['open', 'alpha']);
  await t.shows('\x1b[J');
  const { id } = (await h.rows()).at(-1);
  await runCct(['close', '--endpoint', h.endpoint, id]);
  assert.equal((await t.ended()).code, 255);
  assert.ok(t.raw.includes(`shell ${id} was closed\r\n`), t.raw);
});

describe('an endpoint that does not work is named, with the reason', { concurrency: true }, () => {
  const fails = async (url, reason, opts) => {
    const r = await runCct(['ls', '--endpoint', url], opts);
    assert.deepEqual([r.code, r.stdout], [255, '']);
    assert.ok(r.stderr.startsWith(`cct: ${url}: `), r.stderr);
    assert.match(r.stderr, reason);
    assert.equal(r.stderr.split('\n').length, 2, r.stderr);
  };
  const NOT_CC = /is not code-conductor with the code-terminal plugin/;

  test('a closed port', OPTS, async () => fails(await closedPort(), /cannot reach.*--endpoint or CCT_ENDPOINT/));

  test('a port that never answers', OPTS, async () => {
    const server = net.createServer(() => {});
    try { await fails(await listen(server), /cannot reach.*timed out/, { constants: { ANSWER_TIMEOUT_S: 0.2 } }); } finally { server.close(); }
  });

  test('a server that does not speak HTTP', OPTS, async () => {
    const server = net.createServer((s) => { s.on('error', () => {}); s.end('220 mail.test ESMTP\r\n'); });
    try { await fails(await listen(server), NOT_CC); } finally { server.close(); }
  });

  for (const [what, status, body] of [
    ['a page for every path', 200, '<h1>hello</h1>'], ['an empty answer', 200, ''], ['a page for a missing path', 404, 'Not Found'],
    ['other JSON', 200, '[]'], ['another JSON object', 200, '{"a": 1}'],
  ]) {
    test(`an HTTP server that is not cc: ${what}`, OPTS, async () => {
      const server = http.createServer((_req, res) => { res.statusCode = status; res.end(body); });
      try { await fails(await listen(server), NOT_CC); } finally { server.close(); }
    });
  }

  test('cc without the plugin', OPTS, async () => {
    const fake = await startFakeCc();
    try { await fails(fake.url, /unknown or disabled plugin 'code-terminal'/); } finally { await fake.close(); }
  });

  test("a port equal to the backend's own", OPTS, async () => {
    // Another loopback address, as the backend holds the port on 127.0.0.1.
    const relay = await startRelay(new URL(h.endpoint).port, { host: '127.0.0.2', port: h.plugin.port });
    try { await fails(relay.url, /request refused: Host names this backend's own port/); } finally { await relay.close(); }
  });

  for (const url of ['https://127.0.0.1:1', '127.0.0.1:8787', 'http://', 'http://127.0.0.1:port', 'http://[::1']) {
    test(`the address ${url}`, OPTS, () => fails(url, /./));
  }
  for (const path of ['/#/x', '/?project=alpha', '/plugins/code-terminal/']) {
    test(`an address copied from the browser: ${path}`, OPTS, () => fails(`${h.endpoint}${path}`, /base address, such as http:\/\/127\.0\.0\.1:8787/));
  }
  test('a path that is not ASCII', OPTS, () => fails(`${h.endpoint}/caf\u00e9`, /path that is not ASCII/));
  test('port 0', OPTS, () => fails('http://127.0.0.1:0', /port 0/));
});

// Invariant: Host and Origin are the pair a browser sends for the same address, whatever its spelling.
test('the request names the endpoint as a browser would', OPTS, async () => {
  const seen = [];
  const server = http.createServer((req, res) => { seen.push([req.headers.host, req.headers.origin, req.url]); res.end('{"sessions": []}'); });
  const { port } = new URL(await listen(server));
  const v6 = http.createServer(server.listeners('request')[0]);
  const hasV6 = await new Promise((r) => { v6.once('error', () => r(false)); v6.listen(0, '::1', () => r(true)); });
  try {
    for (const url of [`http://127.0.0.1:${port}`, `http://LOCALHOST:${port}/cc/`, ...(hasV6 ? [`http://[::1]:${v6.address().port}/`] : [])]) {
      assert.equal((await runCct(['ls', '--endpoint', url])).code, 0, url);
      const { host, origin, pathname } = new URL(url);
      assert.deepEqual(seen.pop(), [host, origin, `${pathname.replace(/\/$/, '')}/plugins/code-terminal/api/sessions`]);
    }
  } finally { server.close(); v6.close(); }
});

test('port 80 is connected to, and left out of the request as a browser does', OPTS, async () => {
  const seen = [];
  const server = http.createServer((req, res) => { seen.push([req.headers.host, req.headers.origin]); res.end('{"sessions": []}'); });
  const to = Number(new URL(await listen(server)).port);
  try {
    for (const url of ['http://cc.test', 'http://cc.test:80/']) {
      const r = await runCct(['ls', '--endpoint', url], { dial: { from: ['cc.test', 80], to } });
      assert.equal(r.code, 0, r.stderr);
      assert.deepEqual(seen.pop(), ['cc.test', 'http://cc.test'], url);
    }
  } finally { server.close(); }
});
