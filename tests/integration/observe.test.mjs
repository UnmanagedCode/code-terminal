import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startScratchCc, startSession, useTool } from '../../harness/scratch-cc.mjs';
import { until } from '../helpers.mjs';
import { namedRanges } from '../observerRig.mjs';
import { which } from '../realShells.mjs';
import { SKIP, attach, newShell, pluginApi } from './realCc.mjs';

const HEADER = 'Automatic message from Code Terminal, not from the user.';
// A prompt naming one of these holds the session's turn open for about that long.
const HOLD = { short: 'HOLDSHORT', long: 'HOLDLONG' };
const DONE = { type: 'result', subtype: 'success', stop_reason: 'end_turn' };
const held = (text, ms) => ({ on: { type: 'prompt', text }, emit: [{ type: 'system', subtype: 'noop' }, DONE], delay_ms: ms / 2 });
// A turn that stays open until it is interrupted: a delayed one would hold the interrupt back too.
const OPEN = 'HOLDOPEN';
const scenario = {
  turns: [
    held(HOLD.short, 6000), held(HOLD.long, 60_000),
    { on: { type: 'prompt', text: OPEN }, emit: [{ type: 'system', subtype: 'noop' }] },
    { on: { type: 'control', subtype: 'interrupt' }, emit: [DONE] },
    ...Array.from({ length: 40 }, () => ({ on: { type: 'prompt' }, emit: [DONE] })),
  ],
};
// Past the 64 Mi characters an observer's buffer holds.
const LAST = 9_000_000;
const FLOOD = `seq ${LAST}; echo DONE-$((1+1))\r`;
// So far past it that the program cannot end while the terminal is paused.
const ENDLESS = 200_000_000;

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
  // The new output a message names for `shell`, read as its receiver would; `peek` leaves it held.
  const named = async (shell, message) => {
    let text = '';
    for (const [since, end] of namedRanges(shell, message)) {
      text += (await useTool(scratch, row.sessionId, 'read_shell', { shell, since, until: end, mode: 'peek' })).text;
    }
    return text;
  };
  return {
    sessionId: row.sessionId,
    messages,
    row: rowNow,
    use: (tool, args) => useTool(scratch, row.sessionId, tool, args),
    // Resolves the first message holding all of `parts`.
    message: (parts, ms = 30_000) => until(async () => (await messages()).find((m) => parts.every((p) => m.includes(p))), ms, `a message with ${parts.join(', ')}`),
    // Resolves the first message holding all of `parts` whose named output of `shell` matches `pattern`.
    reading: (shell, pattern, parts = []) => until(async () => {
      for (const message of await messages()) {
        if (![shell, ...parts].every((p) => message.includes(p))) continue;
        const text = await named(shell, message);
        if (pattern.test(text)) return { message, text };
      }
    }, 30_000, `a message about ${shell} naming ${pattern}`),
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
  const { message } = await agent.reading(shell, /^one-2$/m, ['Exit code 0']);
  assert.ok(!message.includes('one-2'), message);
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
  await agent.reading(shell, />>>/);
  await type(shell, 'print(6*7)\r');
  await agent.reading(shell, /^42$/m, ['new output']);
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
  const news = await agent.reading(shell, /^next-2$/m);
  assert.ok(!news.text.includes('peek-2'), news.text);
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

// A file a program in the shell writes: what shows that a key reached it while its output is not read.
const marker = (name) => path.join(scratch.tmp, name);
const written = (file) => until(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8'), 15_000, `${file} to be written`);
// Resolves once the process named in `pidFile` has written nothing for a while: every buffer on the way is full, so the
// terminal helper is held by its output. `paused` alone is reported before that.
async function blocked(pidFile) {
  const pid = (await written(pidFile)).trim();
  const wrote = () => /^wchar: (\d+)$/m.exec(fs.readFileSync(`/proc/${pid}/io`, 'utf8'))[1];
  let last = wrote();
  let since = Date.now();
  await until(() => {
    const now = wrote();
    if (now !== last) [last, since] = [now, Date.now()];
    return Date.now() - since >= 1000;
  }, 120_000, 'the program to block on its output');
}

// Invariant: a key typed to a paused program reaches it during the pause.
// A plain `read`: one that changes the terminal's mode can wait for output that is not read.
test('a key typed during a pause reaches the program', { ...opts, timeout: 600_000 }, async () => {
  const agent = await observer();
  const shell = await userShell();
  await observe(agent, shell);
  const file = marker(`key-${shell}`);
  const pid = marker(`key-pid-${shell}`);
  await type(shell, `bash -c 'seq ${ENDLESS} & echo $! > ${pid}; read -r key; echo "got $key" > ${file}; kill $!'\r`);
  await paused(shell);
  await blocked(pid);
  assert.ok(!fs.existsSync(file));
  await type(shell, 'q\r');
  assert.equal(await written(file), 'got q\n');
  assert.deepEqual((await observersOf(shell)).map((o) => o.paused), [true], 'the key arrived during the pause');
  await agent.use('observe_shell', { shell, stop: true });
});

// Invariant: Ctrl+C from the user ends a paused flood while it is still paused, and what was printed before is read once, gapless.
test('Ctrl+C ends a paused flood during the pause, and every number printed before it is read once', { ...opts, timeout: 600_000 }, async () => {
  const agent = await observer();
  const shell = await userShell();
  let since = await observe(agent, shell);
  await agent.hold(HOLD.long);
  const file = marker(`int-${shell}`);
  const pid = marker(`int-pid-${shell}`);
  // A subshell that becomes `seq`, so that its pid can be told and Ctrl+C still ends it.
  await type(shell, `bash -c 'trap "echo stopped > ${file}; exit 130" INT; (echo $BASHPID > ${pid}; exec seq ${ENDLESS}); echo DONE-$((1+1))'\r`);
  await paused(shell);
  await blocked(pid);
  await type(shell, '\x03');
  assert.equal(await written(file), 'stopped\n');
  assert.deepEqual((await observersOf(shell)).map((o) => o.paused), [true], 'the program ended during the pause');

  let next = 1;
  let rest = '';
  let other = null;
  while (true) {
    const r = await agent.use('read_shell', { shell, since, until: since + 1_000_000 });
    assert.ok(!r.missed, JSON.stringify({ since, position: r.position }));
    if (r.position === since) {
      if (!(await observersOf(shell))[0].paused && rest.endsWith('$ ')) break;
      await new Promise((res) => setTimeout(res, 100));
      continue;
    }
    since = r.position;
    const lines = (rest + r.text).split('\n');
    rest = lines.pop();
    for (const line of lines) {
      // The interrupt can cut the last number short: what follows the first other line holds no whole one.
      if (other === null && line === String(next)) next++;
      else if (next > 1) other ??= line;
      if (other !== null) assert.doesNotMatch(line, /^DONE-2$|^\d{9,}$/);
    }
  }
  assert.ok(next > 7_000_000, `only ${next - 1} numbers before the interrupt`);
  // The cut line may have no end, so that the prompt follows it on the same one.
  other ??= rest;
  assert.ok(next <= ENDLESS, 'the flood ran to its end');
  // The line that ended the run is the cut one, or the interrupt's echo: never a number out of order.
  assert.ok(String(next).startsWith(/^\d*/.exec(other)[0]), `after ${next - 1} came ${JSON.stringify(other)}`);
});

// Invariant: an answer to a call whose turn was interrupted counts nothing, so the command is still told.
test('a wait abandoned by an interrupt counts nothing, and its command is told afterwards', opts, async () => {
  const agent = await observer();
  const shell = await userShell();
  await observe(agent, shell);
  await agent.hold(OPEN);
  const { turnEndSeq } = await agent.row();
  const wait = agent.use('wait_shell', { shell, text: ['abandoned-2'], timeoutMs: 90_000 });
  // Nothing tells that the call is under way; were it late, it would be of the next turn and count, failing below.
  await new Promise((r) => setTimeout(r, 2000));
  await scratch.api('POST', '/mcp/tools/interrupt_turn', { sessionId: agent.sessionId });
  await agent.idle(15_000);
  // cc counts a turn's end just after it lists the session idle.
  await until(async () => (await agent.row()).turnEndSeq > turnEndSeq, 15_000, 'the turn end to be counted');
  // A later turn, so that only which turn asked tells the answer from one that is read.
  await agent.hold(HOLD.short);
  await type(shell, 'echo abandoned-$((1+1))\r');
  const result = await wait;
  assert.equal(result.reason, 'text', JSON.stringify(result));
  assert.equal((await agent.row()).status, 'turn');
  await agent.reading(shell, /^abandoned-2$/m, ['Exit code 0']);
});

