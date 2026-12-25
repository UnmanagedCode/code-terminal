import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PLUGIN_ID, addProviderProject, createWorktree, startScratchCc, startSession, useTool } from '../../harness/scratch-cc.mjs';
import { which } from '../realShells.mjs';
import { SKIP, attach, newShell, pluginApi } from './realCc.mjs';

let scratch;
let worktree;
let remotePath;
const session = {};

before(async () => {
  if (SKIP) return;
  scratch = await startScratchCc();
  worktree = await createWorktree(scratch, 'alpha', 'feature');
  remotePath = await addProviderProject(scratch, { system: 'ref', name: 'remote1' });
  // cc starts a session in plan mode unless told otherwise.
  const start = async (name, body) => { session[name] = (await startSession(scratch, { mode: 'bypassPermissions', ...body })).sessionId; };
  await start('main', { project: 'alpha' });
  await start('feature', { project: 'alpha', worktree: worktree.name });
  await start('planner', { project: 'alpha', mode: 'plan' });
  await start('conductor', { project: '.conduct' });
}, { timeout: 300_000 });

after(async () => { if (scratch) await scratch.stop(); });

const opts = { skip: SKIP, timeout: 120_000 };

const use = (who, tool, args) => useTool(scratch, session[who], tool, args);

// A run_code program of the session.
async function runCode(who, code) {
  const res = await fetch(`${scratch.url}/mcp/${session[who]}/tools/run_code`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
  return res.json();
}

async function open(who, args) {
  const r = await use(who, 'open_shell', args);
  assert.ok(r.shell, JSON.stringify(r));
  return r;
}

const reachable = async (who) => (await use(who, 'list_shells')).shells.map((s) => s.shell);

test('cc accepts the manifest and offers its tools to a session', opts, async () => {
  const { rows } = await scratch.api('GET', '/api/plugins');
  assert.deepEqual(rows.find((p) => p.id === PLUGIN_ID).errors ?? [], []);
  const listed = await scratch.api('GET', `/mcp/${session.main}/tools`);
  const manifest = JSON.parse(fs.readFileSync(new URL('../../conductor.plugin.json', import.meta.url), 'utf8'));
  for (const t of manifest.mcp.tools) assert.equal(listed.find((l) => l.name === `${PLUGIN_ID}__${t.name}`)?.description, t.description, t.name);
});

test('real sessions get their scope: a worktree, the main checkout, plan mode, a conductor', opts, async () => {
  const main = await open('main', { name: 'main shell' });
  const feature = await open('feature', { name: 'feature shell' });
  const users = await newShell(scratch, { project: 'beta' });
  assert.deepEqual([main.worktree, feature.worktree], [null, worktree.name]);
  assert.deepEqual(await reachable('main'), [main.shell]);
  assert.deepEqual(await reachable('feature'), [feature.shell]);
  assert.deepEqual((await reachable('conductor')).sort(), [main.shell, feature.shell, users].sort());
  assert.equal((await use('main', 'read_shell', { shell: feature.shell })).code, 'SHELL_UNKNOWN');
  assert.deepEqual(await reachable('planner'), [main.shell]);
  assert.equal((await use('planner', 'read_shell', { shell: main.shell })).shell, main.shell);
  for (const [tool, args] of [['open_shell', { name: 'x' }], ['type_shell', { shell: main.shell, text: 'x', quietMs: 100 }], ['close_shell', { shell: main.shell }]]) {
    assert.equal((await use('planner', tool, args)).code, 'PLAN_MODE', tool);
  }
  const refused = await use('conductor', 'read_shell', { shell: users });
  assert.deepEqual([refused.code, refused.details.shell], ['SHELL_PRIVATE', users]);
  await pluginApi(scratch, 'PUT', `api/sessions/${users}/access`, { access: 'read' });
  assert.equal((await use('conductor', 'read_shell', { shell: users })).shell, users);
  assert.equal((await use('main', 'close_shell', { shell: main.shell })).closed, true);
});

test('open, type, wait and read work together, on this machine and on a provider System', opts, async () => {
  for (const [who, target, dir] of [['feature', {}, worktree.path], ['conductor', { project: 'remote1' }, remotePath]]) {
    const { shell } = await open(who, { name: 'work', ...target });
    const { since } = await use(who, 'type_shell', { shell, text: 'echo "at=$(pwd)="; stty size\n' });
    const found = await use(who, 'wait_shell', { shell, text: [`at=${dir}=`], since, timeoutMs: 20_000 });
    assert.equal(found.reason, 'text', JSON.stringify(found));
    assert.equal((await use(who, 'wait_shell', { shell, quietMs: 300 })).reason, 'quiet');
    const printed = await use(who, 'read_shell', { shell, since });
    assert.match(printed.text, /^40 120$/m);
    assert.match((await use(who, 'read_shell', { shell })).text.replaceAll('\n', ''), new RegExp(`at=${dir}=`));
    const ended = await use(who, 'type_shell', { shell, text: 'exit 3\n', quietMs: 20_000 });
    assert.deepEqual([ended.reason, ended.state.code], ['exit', 3]);
    assert.equal((await use(who, 'close_shell', { shell })).closed, true);
  }
});

test('a command typed through cc gives its exit code and output, on this machine and on a provider System', opts, async () => {
  for (const [who, target] of [['main', {}], ['conductor', { project: 'remote1' }]]) {
    const { shell } = await open(who, { name: 'commands', ...target });
    const run = async (text, args) => {
      const { since } = await use(who, 'type_shell', { shell, text, quietMs: 100 });
      return use(who, 'wait_shell', { shell, since, command: true, timeoutMs: 20_000, ...args });
    };
    const early = await run('echo early\n');
    assert.deepEqual([early.reason, early.commands], ['command', [{ exitCode: 0, output: 'early\n' }]], JSON.stringify(early));
    const two = await run('echo out; (exit 7)\nprintf abc\n');
    assert.deepEqual([two.reason, two.untracked, two.commands], ['command', null, [{ exitCode: 7, output: 'out\n' }, { exitCode: 0, output: 'abc' }]], JSON.stringify(two));
    const pager = await run("printf '\\033[?1049h'; read x; printf '\\033[?1049l'\n");
    assert.deepEqual([pager.reason, pager.untracked], ['untracked', 'full-screen'], JSON.stringify(pager));
    assert.equal((await use(who, 'close_shell', { shell })).closed, true);
  }
});

test('one call edits a file in vim, and the skill\'s example runs through run_code, on this machine and on a provider System', opts, async () => {
  const [, example] = /```js\n([\s\S]*?)```/.exec(fs.readFileSync(new URL('../../claude/skills/shared-terminals/SKILL.md', import.meta.url), 'utf8'));
  const dirs = { main: (await scratch.api('GET', '/api/projects')).find((p) => p.name === 'alpha').path, conductor: remotePath };
  for (const [who, target] of [['main', {}], ['conductor', { project: 'remote1' }]]) {
    const { shell } = await open(who, { name: 'edits', ...target });
    if (which('vim')) {
      const file = path.join(dirs[who], 'edited.md');
      fs.writeFileSync(file, 'first\nlast\n');
      const r = await use(who, 'type_shell', { shell, steps: [
        { text: 'vim edited.md\n', quietMs: 500 }, { text: 'GA!', keys: ['Escape'] }, { text: 'OAbove', keys: ['Escape'] }, { text: ':wq\n' },
      ] });
      assert.equal(fs.readFileSync(file, 'utf8'), 'first\nAbove\nlast!\n', JSON.stringify(r));
      assert.deepEqual([r.unsent, r.commands.map((c) => c.exitCode)], [0, [0]]);
    }
    fs.writeFileSync(path.join(dirs[who], 'log'), Array.from({ length: 300 }, (_, i) => `line ${i}${i === 150 ? ' ERROR' : ''}\n`).join(''));
    await use(who, 'type_shell', { shell, text: 'more log\n' });
    const run = await runCode(who, example.replace(/'[0-9a-f]{8}'/, `'${shell}'`));
    assert.deepEqual([run.resultKind, run.result], ['json', '["line 150 ERROR"]'], JSON.stringify(run));
    assert.equal((await use(who, 'close_shell', { shell })).closed, true);
  }
});

// Invariant: through cc too, the commands typed right after a program was quit give their own exit codes.
test('commands typed right after vim was left give their exit codes, on this machine and on a provider System', { ...opts, skip: SKIP || (which('vim') ? false : 'vim is not on PATH') }, async () => {
  for (const [who, target] of [['main', {}], ['conductor', { project: 'remote1' }]]) {
    const { shell } = await open(who, { name: 'quits', ...target });
    await use(who, 'type_shell', { shell, steps: [{ text: 'vim\n', quietMs: 500 }, { keys: ['Escape'] }, { text: ':qa!\n' }] });
    for (const exitCode of [3, 4]) {
      const r = await use(who, 'type_shell', { shell, text: `(exit ${exitCode})\n`, quietMs: 20_000 });
      assert.deepEqual([r.reason, r.commands.map((c) => c.exitCode)], ['command', [exitCode]], JSON.stringify(r));
    }
    assert.equal((await use(who, 'close_shell', { shell })).closed, true);
  }
});

// Invariant: through a real cc too, the page's key message holds an agent and the shell's next mark frees it.
test('what the user types at the prompt blocks an agent, in a real shell and a real browser socket', opts, async () => {
  const { shell } = await open('main', { name: 'shared' });
  // A command that has finished: the shell is at its prompt.
  assert.equal((await use('main', 'type_shell', { shell, text: 'true\n', quietMs: 20_000 })).reason, 'command');
  const page = await attach(scratch, shell);
  page.send('echo us');
  await page.waitFor('echo us');
  assert.equal((await use('main', 'type_shell', { shell, text: 'rm x\n' })).code, 'USER_TYPING');
  page.send('er\r');
  await page.waitFor(/\x07user\r?\n/); // Right after the mark that starts the command.
  assert.equal(page.closed, null);
  assert.equal((await use('main', 'type_shell', { shell, text: 'echo agent-$((1+1))\n', quietMs: 100 })).shell, shell);
  await page.waitFor('agent-2');
  page.close();
  await use('main', 'close_shell', { shell });
});

// Last: it takes the worktree and its session away.
test('deleting the worktree closes its agent shells and leaves the user\'s', opts, async () => {
  const { shell } = await open('feature', { name: 'doomed' });
  const users = await newShell(scratch, { project: 'alpha', worktree: worktree.name });
  await scratch.api('DELETE', `/api/projects/alpha/worktrees/${worktree.name}?force=1`);
  const end = Date.now() + 60_000;
  let ids;
  do {
    await new Promise((r) => setTimeout(r, 500));
    ids = await reachable('conductor');
  } while (ids.includes(shell) && Date.now() < end);
  assert.ok(!ids.includes(shell), 'the agent shell outlived its worktree');
  assert.ok(ids.includes(users));
});
