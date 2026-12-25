import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { LOOKUP_TIMEOUT_MS } from '../lib/ccClient.js';
import { WAIT_MAX_MS, createTools } from '../lib/tools.js';
import { VIEWS } from '../lib/toolViews.js';
import { callTool, toolHarness, until } from './helpers.mjs';
import { schemaErrors } from './schemaCheck.mjs';

const manifest = JSON.parse(fs.readFileSync(new URL('../conductor.plugin.json', import.meta.url), 'utf8'));

// Invariant: both row menus offer "Open terminal", and it points at the one page the server serves.
test('the manifest adds "Open terminal" to project and worktree menus, pointing at /', () => {
  assert.deepEqual(manifest.menuItems, [
    { label: 'Open terminal', scope: 'project', path: '/' },
    { label: 'Open terminal', scope: 'worktree', path: '/' },
  ]);
  assert.equal(manifest.frontend.path, '/');
});

// Invariant: cc loads the declared directory as a Claude Code plugin, and a skill loads by its frontmatter.
test('the manifest\'s claudePlugin directory holds a plugin whose skills have a name and a description', () => {
  const root = new URL(`../${manifest.claudePlugin}/`, import.meta.url);
  assert.ok(JSON.parse(fs.readFileSync(new URL('.claude-plugin/plugin.json', root), 'utf8')).name);
  const skills = fs.readdirSync(new URL('skills/', root));
  assert.ok(skills.length > 0);
  for (const dir of skills) {
    const [, frontmatter = ''] = /^---\n([\s\S]*?)\n---\n/.exec(fs.readFileSync(new URL(`skills/${dir}/SKILL.md`, root), 'utf8')) ?? [];
    assert.match(frontmatter, new RegExp(`^name: ${dir}$`, 'm'), dir);
    assert.match(frontmatter, /^description: \S/m, dir);
  }
});

const tool = (name) => manifest.mcp.tools.find((t) => t.name === name);

test('the manifest declares exactly the tools the backend runs, each with a text view', () => {
  const declared = manifest.mcp.tools.map((t) => t.name).sort();
  assert.deepEqual(declared, createTools({}).names.sort());
  assert.deepEqual(declared, Object.keys(VIEWS).sort());
});

test('the longest wait plus the caller lookup fits in cc\'s deadline for a call', () => {
  assert.ok(WAIT_MAX_MS + LOOKUP_TIMEOUT_MS < manifest.mcp.timeoutMs);
});

// Invariant: every reason the tracker can give passes the schema and has a sentence of its own.
test('each way a command wait ends passes the outputSchema and has a text view', () => {
  const { untracked: { enum: reasons } } = tool('wait_shell').outputSchema.properties;
  const base = {
    shell: 's', link: 'l', state: { kind: 'running', code: null, signal: null, error: null }, match: null, alreadyOnScreen: false,
    output: 'out', position: 3, missed: false, commands: [{ exitCode: 0, output: 'a' }, { exitCode: null, output: '' }],
  };
  for (const why of ['unsupported', 'program-running', 'user-typed', 'other-input', 'not-started', 'full-screen']) assert.ok(reasons.includes(why), why);
  const seen = new Set();
  for (const untracked of reasons) {
    const r = { ...base, reason: untracked ? 'untracked' : 'command', untracked };
    assert.deepEqual(schemaErrors(tool('wait_shell').outputSchema, r), [], untracked);
    const [first] = VIEWS.wait_shell(r).split('\n');
    assert.ok(first && !first.includes('undefined') && !seen.has(first), first);
    seen.add(first);
  }
});

test('every kind of result of every tool passes its outputSchema, and has a text view', async () => {
  const h = await toolHarness();
  // Runs one call in both formats; `again` is false for a call that changes something, whose text view has its own test.
  const check = async (what, name, args, again = true) => {
    const body = await callTool(h.plugin.port, 'boss', name, args);
    assert.ok(body.structured, `${what}: ${JSON.stringify(body)}`);
    assert.deepEqual(schemaErrors(tool(name).outputSchema, body.structured), [], what);
    if (again) assert.deepEqual(Object.keys(await callTool(h.plugin.port, 'boss', name, args, { format: 'text' })), ['text'], what);
    return body.structured;
  };
  const endWith = async (s, message) => {
    s.term.ws.send(JSON.stringify(message));
    await until(async () => (await h.rows()).find((r) => r.id === s.shell).state.kind !== 'running', 2000, 'the end');
  };
  try {
    await check('no shells', 'list_shells', {});
    const opened = await check('open', 'open_shell', { name: 'x', project: 'alpha' }, false);
    await h.openAsUser('alpha', 'feat');
    const shell = opened.shell;
    await h.setAccess((await h.openAsUser()).shell, 'read');
    await check('private and open shells', 'list_shells', {});
    await check('type', 'type_shell', { shell, text: 'x' });
    await check('screen', 'read_shell', { shell });
    await check('output', 'read_shell', { shell, since: 0 });
    await check('timeout', 'wait_shell', { shell, timeoutMs: 1 });
    await check('quiet', 'wait_shell', { shell, quietMs: 100 });
    h.fake.terminals[0].ws.send(Buffer.from('READY'));
    await check('text', 'wait_shell', { shell, text: ['READY'], since: 0 });
    for (const [why, message] of [['exit code', { type: 'exit', code: 1, signal: null }], ['signal', { type: 'exit', code: null, signal: 'SIGHUP' }], ['failure', { type: 'failed', code: 'ETRANSPORT', error: 'provider died' }]]) {
      const s = await h.openAs('main');
      await endWith(s, message);
      const r = await check(why, 'wait_shell', { shell: s.shell });
      assert.equal(r.reason, 'exit');
      if (why === 'failure') assert.deepEqual(r.state, { kind: 'failed', code: null, signal: null, error: 'ETRANSPORT: provider died' });
    }
    const typed = (await h.use('main', 'type_shell', { shell, text: 'x\n' })).position;
    assert.equal((await check('unsupported', 'wait_shell', { shell, since: typed, command: true })).untracked, 'unsupported');
    await check('ended shells', 'list_shells', {});
    await check('close', 'close_shell', { shell }, false);
  } finally { await h.close(); }
});
