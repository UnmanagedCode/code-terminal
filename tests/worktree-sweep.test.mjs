import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWorktreeSweep } from '../lib/worktreeSweep.js';
import { Refusal } from '../lib/refusal.js';
import { createTools } from '../lib/tools.js';
import { quietLog, until } from './helpers.mjs';

const BORN = '2026-01-01T00:00:00.000Z';

// A sweep over shells given as rows; `cc.rows` is the project's listing, or an error to throw.
function setup(shells, { rows = [{ worktreeName: 'feat', createdAt: BORN }] } = {}) {
  const all = shells.map((s, i) => ({ id: `s${i}`, project: 'alpha', worktree: 'feat', worktreeCreatedAt: BORN, openedBy: 'agent', state: { kind: 'running' }, ...s }));
  const killed = [];
  const cc = { rows, asked: [], async listWorktrees(p) { this.asked.push(p); if (this.rows instanceof Error) throw this.rows; return this.rows; } };
  const manager = { all: () => all.filter((s) => !killed.includes(s.id)), kill: (id) => killed.push(id) };
  return { cc, killed, sweep: createWorktreeSweep({ cc, manager, log: quietLog, intervalMs: 5 }) };
}

test('a worktree missing in two sweeps in a row closes its agent shells only', async () => {
  const { cc, killed, sweep } = setup([{}, { openedBy: 'user' }, { worktree: null }, { worktree: 'kept' }]);
  await sweep.sweep();
  cc.rows = [{ worktreeName: 'kept', createdAt: BORN }];
  await sweep.sweep();
  assert.deepEqual(killed, [], 'one missing listing');
  await sweep.sweep();
  assert.deepEqual(killed, ['s0']);
});

test('a miss that is followed by a listing, or by a cc error, starts the count again', async () => {
  for (const between of [[{ worktreeName: 'feat', createdAt: BORN }], new Refusal(502, 'HOST_UNREACHABLE', 'down')]) {
    const { cc, killed, sweep } = setup([{}], { rows: [] });
    await sweep.sweep();
    cc.rows = between;
    await sweep.sweep();
    cc.rows = [];
    await sweep.sweep();
    assert.deepEqual(killed, []);
  }
});

test('a worktree deleted and created again closes the old shell at once', async () => {
  const { killed, sweep } = setup([{}], { rows: [{ worktreeName: 'feat', createdAt: '2026-02-02T00:00:00.000Z' }] });
  await sweep.sweep();
  assert.deepEqual(killed, ['s0']);
});

test('a project cc no longer knows counts as missing; any other error never closes a shell', async () => {
  const { cc, killed, sweep } = setup([{}], { rows: new Refusal(504, 'HOST_TIMEOUT', 'slow') });
  for (let i = 0; i < 4; i++) await sweep.sweep();
  assert.deepEqual(killed, []);
  cc.rows = new Refusal(404, 'PROJECT_UNKNOWN', 'gone');
  await sweep.sweep();
  assert.deepEqual(killed, []);
  await sweep.sweep();
  assert.deepEqual(killed, ['s0']);
});

test('cc is asked once per project, and not at all without a running agent shell in a worktree', async () => {
  const busy = setup([{}, {}, { project: 'beta' }]);
  await busy.sweep.sweep();
  assert.deepEqual(busy.cc.asked.sort(), ['alpha', 'beta']);
  const idle = setup([{ openedBy: 'user' }, { worktree: null }, { state: { kind: 'exited' } }]);
  await idle.sweep.sweep();
  assert.deepEqual(idle.cc.asked, []);
});

test('a started sweep repeats until stopped', async () => {
  const { killed, sweep } = setup([{}], { rows: [] });
  sweep.start();
  await until(() => killed.length === 1, 2000, 'the sweep');
  sweep.stop();
});

test('open_shell records the creation time cc lists for the worktree it opens in', async () => {
  const opened = [];
  const tools = createTools({
    cc: { listWorktrees: async () => [{ worktreeName: 'other', createdAt: 'no' }, { worktreeName: 'feat', createdAt: BORN }] },
    manager: { get: () => undefined, async create(o) { opened.push(o); throw new Refusal(501, 'STOP', 'enough'); } },
    callers: async () => ({ conductor: false, project: 'alpha', worktree: 'feat', planMode: false }),
  });
  await assert.rejects(tools.call('open_shell', { name: 'x' }, 'feat'), { code: 'STOP' });
  assert.deepEqual([opened[0].worktree, opened[0].worktreeCreatedAt, opened[0].openedBy], ['feat', BORN, 'agent']);
});
