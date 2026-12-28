import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { startScratchCc, startSession, useTool } from '../../harness/scratch-cc.mjs';
import { until } from '../helpers.mjs';
import { which } from '../realShells.mjs';
import { SKIP, attach, newShell, pluginApi } from './realCc.mjs';

const HEADER = 'Automatic message from Code Terminal, not from the user.';
// A prompt naming one of these holds the session's turn open for about that long.
const HOLD = { short: 'HOLDSHORT', long: 'HOLDLONG' };
const DONE = { type: 'result', subtype: 'success', stop_reason: 'end_turn' };
const held = (text, ms) => ({ on: { type: 'prompt', text }, emit: [{ type: 'system', subtype: 'noop' }, DONE], delay_ms: ms / 2 });
const scenario = { turns: [held(HOLD.short, 6000), held(HOLD.long, 60_000), ...Array.from({ length: 40 }, () => ({ on: { type: 'prompt' }, emit: [DONE] }))] };
// Past the 64 Mi characters an observer's buffer holds.
const LAST = 9_000_000;
const FLOOD = `seq ${LAST}; echo DONE-$((1+1))\r`;

let scratch;
before(async () => { if (!SKIP) scratch = await startScratchCc({ scenario }); }, { timeout: 300_000 });
after(async () => { if (scratch) await scratch.stop(); });

const opts = { skip: SKIP, timeout: 300_000 };

// A session of its own for each test, so each sees only its own messages.
async function observer() {
  const row = await startSession(scratch, { project: 'alpha', mode: 'bypassPermissions' });
  const rowNow = async () => (await scratch.api('GET', '/api/instances')).find((r) => r.id === row.id);
  const messages = async () => (await scratch.api('GET', `/api/instances/${row.id}/events?limit=500`)).events
    .filter((e) => typeof e.text === 'string' && e.text.includes(HEADER)).map((e) => e.text);
  return {
    sessionId: row.sessionId,
    messages,
    row: rowNow,
    use: (tool, args) => useTool(scratch, row.sessionId, tool, args),
    // Resolves the first message holding all of `parts`.
    message: (parts, ms = 30_000) => until(async () => (await messages()).find((m) => parts.every((p) => m.includes(p))), ms, `a message with ${parts.join(', ')}`),
    async hold(what) {
      await scratch.api('POST', '/mcp/tools/send_prompt', { sessionId: row.sessionId, text: what });
      await until(async () => (await rowNow()).status === 'turn', 15_000, 'the turn');
    },
    idle: (ms = 90_000) => until(async () => (await rowNow()).status === 'idle', ms, 'the end of the turn'),
    end: () => scratch.api('DELETE', `/api/instances/${row.id}`),
  };
}

// A user's shell that agents can read, at its prompt.
async function userShell() {
  const id = await newShell(scratch, { project: 'alpha' });
  await pluginApi(scratch, 'PUT', `api/sessions/${id}/access`, { access: 'read' });
  const page = await attach(scratch, id);
  await page.waitFor(/\$ /);
  page.close();
  return id;
}

// What the user types, from a page that leaves again.
async function type(shell, text) {
  const page = await attach(scratch, shell);
  page.send(text);
  await new Promise((r) => setTimeout(r, 200));
  page.close();
  // The shell takes no other client until this one is gone.
  await until(() => page.closed !== null, 30_000, 'the page to close');
}

async function printed(shell, pattern, ms = 120_000) {
  const page = await attach(scratch, shell);
  try { await page.waitFor(pattern, ms); } finally { page.close(); }
}

const observersOf = async (shell) => (await pluginApi(scratch, 'GET', 'api/sessions')).json.sessions.find((s) => s.id === shell)?.observers;
const paused = (shell) => until(async () => (await observersOf(shell)).some((o) => o.paused), 120_000, 'the pause');
const unobserved = (shell) => until(async () => !(await observersOf(shell))?.length, 15_000, 'no observers');

async function observe(agent, shell, args = {}) {
  const r = await agent.use('observe_shell', { shell, ...args });
  assert.equal(r.observing, true, JSON.stringify(r));
  return r.position;
}

// Invariant: through a real cc, a command the user types is reported to the observing session with its exit code.
test('each command the user types is reported with its exit code', opts, async () => {
  const agent = await observer();
  const shell = await userShell();
  await observe(agent, shell);
  await type(shell, 'echo one-$((1+1))\r');
  await agent.message([shell, 'Exit code 0', 'one-2']);
  await type(shell, 'false\r');
  await agent.message([shell, 'Exit code 1']);
  // cc's rows carry what decides whether a session takes a message during a turn.
  const row = await agent.row();
  assert.deepEqual([typeof row.backend, typeof row.model, typeof row.rewriteBlocksPrompts], ['string', 'string', 'boolean'], JSON.stringify(row));
});

// Invariant: inside a program that keeps running, its answer arrives once it falls silent.
test('a REPL\'s answer arrives after the silence', { ...opts, skip: SKIP || (which('python3') ? false : 'python3 is not on PATH') }, async () => {
  const agent = await observer();
  const shell = await userShell();
  await observe(agent, shell, { wake: 'output', quietMs: 1000 });
  await type(shell, 'python3 -q\r');
  await agent.message([shell, '>>>']);
  await type(shell, 'print(6*7)\r');
  await agent.message([shell, 'new output', '\n42\n']);
});

// Invariant: every way observing ends reaches the page, and the session is told why, except after its own stop or end.
test('each ending is told as it happened', opts, async () => {
  const agent = await observer();
  const one = async (act) => {
    const shell = await userShell();
    await observe(agent, shell);
    await act(shell);
    await unobserved(shell);
    return shell;
  };
  const stopped = await one(async (shell) => assert.equal((await agent.use('observe_shell', { shell, stop: true })).observing, false));
  const byUser = await one((shell) => pluginApi(scratch, 'DELETE', `api/sessions/${shell}/observers/${agent.sessionId}`));
  await agent.message([byUser, 'the user stopped your observing']);
  const hidden = await one((shell) => pluginApi(scratch, 'PUT', `api/sessions/${shell}/access`, { access: 'private' }));
  await agent.message([hidden, 'is private now']);
  const exited = await one((shell) => type(shell, 'exit 3\r'));
  await agent.message([exited, 'has ended']);
  const shut = await userShell();
  await observe(agent, shut);
  assert.equal((await pluginApi(scratch, 'DELETE', `api/sessions/${shut}`)).status, 204);
  await agent.message([shut, 'has ended']);
  assert.ok(!(await agent.messages()).some((m) => m.includes(stopped)), 'told of its own stop');

  const gone = await userShell();
  await observe(agent, gone);
  await agent.end();
  await unobserved(gone);
});

// Invariants: a peeked range wakes nobody and stays complete; what was consumed reads the same while kept, then is missed.
test('peeking does not wake, and reading again gives the same text while it is kept', opts, async () => {
  const agent = await observer();
  const shell = await userShell();
  const start = await observe(agent, shell, { wake: 'output', quietMs: 500 });
  await agent.hold(HOLD.short);
  await type(shell, 'echo peek-$((1+1))\r');
  await printed(shell, /^peek-2\r?$/m);
  const peeked = await agent.use('read_shell', { shell, since: start, mode: 'peek' });
  assert.match(peeked.text, /^peek-2$/m);
  await agent.idle();
  await new Promise((r) => setTimeout(r, 1500));
  assert.deepEqual(await agent.messages(), []);
  await type(shell, 'echo next-$((1+1))\r');
  const news = await agent.message([shell, 'next-2']);
  assert.ok(!news.includes('peek-2'), news);
  const again = () => agent.use('read_shell', { shell, since: start, until: peeked.position });
  assert.equal((await again()).text, peeked.text);
  assert.equal((await again()).text, peeked.text);
  await type(shell, 'seq 300000; echo DONE-$((1+1))\r');
  await printed(shell, /^DONE-2\r?$/m);
  // Still kept while the shell is observed; ending the observation drops all but the last 1 Mi.
  assert.equal((await again()).text, peeked.text);
  await agent.use('observe_shell', { shell, stop: true });
  assert.equal((await again()).missed, true);
});

// Invariant: past the real limit the terminal waits, the session is told so during its turn, and reading in pieces gives every line once.
test('a flood pauses the terminal, and reading in pieces gives every number exactly once', { ...opts, timeout: 600_000 }, async () => {
  const agent = await observer();
  const shell = await userShell();
  let since = await observe(agent, shell);
  await agent.hold(HOLD.long);
  await type(shell, FLOOD);
  await paused(shell);
  const notice = await agent.message([shell, 'is full']);
  assert.equal((await agent.row()).status, 'turn', 'the notice waited for the turn to end');
  assert.match(notice, new RegExp(`^${HEADER} Your read buffer for shell \`${shell}\` is full: positions ${since} to \\d+ are waiting to be consumed\\. The terminal is paused until then\\.$`));

  let next = 1;
  let rest = '';
  let done = false;
  while (!done) {
    const r = await agent.use('read_shell', { shell, since, until: since + 1_000_000 });
    assert.ok(!r.missed, JSON.stringify({ since, position: r.position }));
    if (r.position === since) { await new Promise((res) => setTimeout(res, 100)); continue; }
    since = r.position;
    const lines = (rest + r.text).split('\n');
    rest = lines.pop();
    for (const line of lines) {
      if (/^\d+$/.test(line)) { assert.equal(Number(line), next, `a number is missing or doubled at ${next}`); next++; }
      else if (line === 'DONE-2') done = true;
    }
  }
  assert.equal(next, LAST + 1);
  assert.deepEqual((await observersOf(shell)).map((o) => o.paused), [false]);
});

// Invariant: skipping, the stop button and the session's end each let a paused terminal go on.
test('a paused flood resumes when it is skipped, stopped or its observer ends', { ...opts, timeout: 600_000 }, async () => {
  const ways = {
    skip: async (agent, shell) => {
      const skip = async () => {
        const r = await agent.use('read_shell', { shell, mode: 'skip' });
        assert.ok(r.skipped > 0, JSON.stringify(r));
      };
      // The notice starts a turn of its own; once it is over, an answer to this session reaches no turn and counts nothing.
      await agent.message([shell, 'is full']);
      await agent.idle();
      await skip();
      assert.ok((await observersOf(shell)).some((o) => o.paused), 'a skip by an idle session resumed the terminal');
      await agent.hold(HOLD.short);
      await skip();
    },
    stop: async (agent, shell) => assert.equal((await pluginApi(scratch, 'DELETE', `api/sessions/${shell}/observers/${agent.sessionId}`)).status, 204),
    end: (agent) => agent.end(),
  };
  for (const [way, resume] of Object.entries(ways)) {
    const agent = await observer();
    const shell = await userShell();
    await observe(agent, shell);
    await type(shell, FLOOD);
    await paused(shell);
    await resume(agent, shell);
    // A skip makes room for one more buffer, which is more than the flood has left.
    await printed(shell, /^DONE-2\r?$/m);
    assert.ok(!(await observersOf(shell)).some((o) => o.paused), way);
    await agent.use('observe_shell', { shell, stop: true }).catch(() => {});
  }
});
