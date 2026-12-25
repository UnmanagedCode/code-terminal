import { test } from 'node:test';
import assert from 'node:assert/strict';
import { api, callTool, toolHarness, until } from './helpers.mjs';

const withTools = (fn) => async () => {
  const h = await toolHarness();
  try { await fn(h); } finally { await h.close(); }
};
const ids = async (h, session) => (await h.use(session, 'list_shells')).shells.map((s) => s.shell).sort();
// Every tool that names a shell, with arguments that would work.
const ON_SHELL = { read_shell: {}, wait_shell: { timeoutMs: 1 }, type_shell: { text: 'x', quietMs: 100 }, close_shell: {} };
const codes = async (h, session, shell) => Object.fromEntries(await Promise.all(Object.entries(ON_SHELL).map(async ([tool, args]) => [tool, (await h.use(session, tool, { shell, ...args })).code ?? 'ok'])));
const all = (code) => ({ read_shell: code, wait_shell: code, type_shell: code, close_shell: code });

test("a user's shell starts private, an agent's at type", withTools(async (h) => {
  await h.openAsUser();
  await h.openAs('main');
  assert.deepEqual((await h.rows()).map((r) => [r.openedBy, r.access, r.name]), [['user', 'private', null], ['agent', 'type', 'work']]);
}));

test('a worker reaches only the shells of its exact checkout; a conductor reaches all', withTools(async (h) => {
  const main = await h.openAs('main');
  const feat = await h.openAs('feat');
  const beta = await h.openAs('other');
  assert.deepEqual([main.worktree, feat.worktree, beta.project], [null, 'feat', 'beta']);
  assert.deepEqual(await ids(h, 'main'), [main.shell]);
  assert.deepEqual(await ids(h, 'feat'), [feat.shell]);
  assert.deepEqual(await ids(h, 'other'), [beta.shell]);
  assert.deepEqual(await ids(h, 'boss'), [main.shell, feat.shell, beta.shell].sort());
  assert.deepEqual(await codes(h, 'main', feat.shell), all('SHELL_UNKNOWN'));
  assert.deepEqual(await codes(h, 'feat', main.shell), all('SHELL_UNKNOWN'));
  assert.deepEqual(await h.use('main', 'read_shell', { shell: feat.shell }), await h.use('main', 'read_shell', { shell: 'no-such-shell' }), 'out of scope and unknown must look the same');
  assert.equal((await h.use('boss', 'read_shell', { shell: feat.shell })).shell, feat.shell);
}));

test('a private shell shows only that it exists, to a conductor too, and refuses every use', withTools(async (h) => {
  const s = await h.openAsUser('alpha', 'feat');
  await h.print(s, '\x1b]0;secret title\x07secret text');
  for (const session of ['feat', 'boss']) {
    const [row] = (await h.use(session, 'list_shells')).shells;
    const link = `http://cc.internal/#plugin/code-terminal/?project=alpha&worktree=feat&shell=${s.shell}`;
    assert.deepEqual(row, {
      shell: s.shell, number: 1, project: 'alpha', worktree: 'feat', access: 'private', link,
      openedBy: null, name: null, title: null, state: null, userLine: null, position: null,
    });
    assert.deepEqual(await codes(h, session, s.shell), all('SHELL_PRIVATE'));
    assert.deepEqual((await h.use(session, 'read_shell', { shell: s.shell })).details, { shell: s.shell, link });
  }
}));

test('at read, agents read and wait but neither type nor close', withTools(async (h) => {
  const s = await h.openAsUser('alpha', null, 'read');
  assert.deepEqual(await codes(h, 'main', s.shell), { read_shell: 'ok', wait_shell: 'ok', type_shell: 'SHELL_READ_ONLY', close_shell: 'SHELL_READ_ONLY' });
  assert.equal(h.typed(s.term), '');
}));

test('raising access exposes what was printed before it', withTools(async (h) => {
  const s = await h.openAsUser();
  s.term.ws.send(Buffer.from('printed while private\r\n'));
  await h.setAccess(s.shell, 'read');
  const found = await h.use('main', 'wait_shell', { shell: s.shell, text: ['while private'], since: 0, timeoutMs: 2000 });
  assert.equal(found.reason, 'text');
  assert.match((await h.use('main', 'read_shell', { shell: s.shell })).text, /printed while private/);
}));

test('lowering access applies to the next call, also on an agent\'s own shell', withTools(async (h) => {
  const s = await h.openAs('main');
  await h.setAccess(s.shell, 'private');
  assert.deepEqual(await codes(h, 'main', s.shell), all('SHELL_PRIVATE'));
}));

test('a shell made private while a call types or waits gives the refusal and none of its text', withTools(async (h) => {
  for (const [tool, args, count] of [
    ['type_shell', { steps: [{ text: 'a', quietMs: 5000 }, { text: 'b' }] }, '1 of 2 steps'], ['type_shell', { text: 'a', quietMs: 5000 }, '1 of 1 steps'], ['wait_shell', { quietMs: 5000 }, ''],
  ]) {
    for (const format of ['json', 'text']) {
      const s = await h.openAs('main');
      const call = callTool(h.plugin.port, 'main', tool, { shell: s.shell, ...args }, { format });
      if (tool === 'type_shell') await until(() => h.typed(s.term) === 'a', 2000, 'the first step');
      await h.print(s, 'secret text');
      await h.setAccess(s.shell, 'private');
      const r = await call;
      assert.equal(r.code, 'SHELL_PRIVATE');
      assert.ok(r.error.includes(count), r.error);
      assert.doesNotMatch(JSON.stringify(r), /secret/);
      assert.equal(h.typed(s.term), tool === 'type_shell' ? 'a' : '');
      await h.setAccess(s.shell, 'type');
      await h.use('main', 'close_shell', { shell: s.shell });
    }
  }
}));

test('no tool changes an access level', withTools(async (h) => {
  const s = await h.openAsUser('alpha', null, 'read');
  const own = await h.openAs('main');
  const secret = await h.openAsUser();
  const levels = async () => Object.fromEntries((await h.rows()).map((r) => [r.id, r.access]));
  const before = await levels();
  assert.deepEqual(before, { [s.shell]: 'read', [own.shell]: 'type', [secret.shell]: 'private' });
  // Every call is valid, so each reaches its handler: it works, or is refused for the shell's level or opener.
  assert.equal((await h.use('main', 'list_shells')).shells.length, 3);
  const { shell: extra } = await h.openAs('main');
  assert.deepEqual(await codes(h, 'main', secret.shell), all('SHELL_PRIVATE'));
  assert.deepEqual(await codes(h, 'main', s.shell), { read_shell: 'ok', wait_shell: 'ok', type_shell: 'SHELL_READ_ONLY', close_shell: 'SHELL_READ_ONLY' });
  const { close_shell: _last, ...using } = ON_SHELL;
  for (const [tool, args] of Object.entries(using)) assert.equal((await h.use('main', tool, { shell: own.shell, ...args })).code, undefined, tool);
  assert.deepEqual(await levels(), { ...before, [extra]: 'type' });
  assert.equal((await h.use('main', 'close_shell', { shell: extra })).closed, true);
  assert.deepEqual(await levels(), before);
  // Nor does a tool take a level.
  for (const [tool, args] of [['open_shell', { name: 'x' }], ...Object.entries(ON_SHELL).map(([t, a]) => [t, { shell: s.shell, ...a }])]) {
    assert.equal((await h.use('main', tool, { ...args, access: 'type' })).code, 'INVALID_ARGUMENT', tool);
  }
  assert.deepEqual(await levels(), before);
}));

test('an unknown, dead or missing caller is refused, and so is every call while cc cannot be asked', withTools(async (h) => {
  h.fake.instances.push({ ...h.fake.instances[0], sessionId: 'gone', status: 'exited' }, { ...h.fake.instances[0], sessionId: 'broke', status: 'crashed' });
  for (const session of ['nobody', 'gone', 'broke', null, '', 'mai']) assert.equal((await h.use(session, 'list_shells')).code, 'CALLER_UNKNOWN', String(session));
  h.fake.refuseAll = { status: 500, body: { error: 'boom' } };
  const r = await h.use('main', 'list_shells');
  assert.deepEqual([r.code, r.error, r.shells], ['HOST_REFUSED', 'boom', undefined]);
  h.fake.refuseAll = { status: 200, body: {} };
  assert.equal((await h.use('main', 'list_shells')).code, 'HOST_BAD_RESPONSE');
}));

test('a live row wins over a dead one with the same id', withTools(async (h) => {
  h.fake.instances.unshift({ ...h.fake.instances.find((r) => r.sessionId === 'other'), sessionId: 'main', status: 'exited' });
  const s = await h.openAs('main');
  assert.equal(s.project, 'alpha');
}));

test('plan mode allows exactly list, read and wait, and is asked again on every call', withTools(async (h) => {
  const s = await h.openAs('main');
  assert.equal((await h.use('planner', 'list_shells')).shells.length, 1);
  assert.deepEqual(await codes(h, 'planner', s.shell), { read_shell: 'ok', wait_shell: 'ok', type_shell: 'PLAN_MODE', close_shell: 'PLAN_MODE' });
  assert.equal((await h.use('planner', 'open_shell', { name: 'x' })).code, 'PLAN_MODE');
  assert.equal(h.typed(s.term), '');
  const row = h.fake.instances.find((r) => r.sessionId === 'planner');
  row.mode = 'acceptEdits';
  assert.equal((await h.use('planner', 'type_shell', { shell: s.shell, text: 'x', quietMs: 100 })).code, undefined);
  row.mode = 'plan';
  assert.equal((await h.use('planner', 'type_shell', { shell: s.shell, text: 'x', quietMs: 100 })).code, 'PLAN_MODE');
}));

test('open_shell opens in the caller\'s checkout; only a conductor may name another, and must name one', withTools(async (h) => {
  for (const args of [{ project: 'beta' }, { worktree: 'feat' }, { project: 'alpha', worktree: 'feat' }]) {
    assert.equal((await h.use('main', 'open_shell', { name: 'x', ...args })).code, 'OUT_OF_SCOPE', JSON.stringify(args));
  }
  assert.equal((await h.use('feat', 'open_shell', { name: 'x', project: 'alpha' })).worktree, 'feat', 'its own project named, its own worktree kept');
  assert.equal((await h.use('boss', 'open_shell', { name: 'x' })).code, 'PROJECT_REQUIRED');
  assert.equal((await h.use('boss', 'open_shell', { name: 'x', worktree: 'feat' })).code, 'PROJECT_REQUIRED');
  const main = await h.openAs('boss', { project: 'alpha' });
  const feat = await h.openAs('boss', { project: 'alpha', worktree: 'feat' });
  assert.deepEqual([main.worktree, feat.worktree], [null, 'feat']);
  assert.equal(feat.term.spec.worktree, 'feat');
}));

test('the page cannot make a shell an agent\'s', withTools(async (h) => {
  await api(h.plugin.port, 'POST', '/api/sessions', { project: 'alpha', worktree: null, cols: 80, rows: 24, openedBy: 'agent', name: 'x', access: 'type' });
  const [row] = await h.rows();
  assert.deepEqual([row.openedBy, row.access, row.name], ['user', 'private', null]);
}));
