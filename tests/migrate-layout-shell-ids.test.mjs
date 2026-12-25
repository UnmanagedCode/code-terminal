import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createLayoutStore } from '../lib/layoutStore.js';
import { migrateLayoutShellIds } from '../lib/migrateLayoutShellIds.js';
import { tmpDir } from './helpers.mjs';

const A = '0b7c1f5e-3c1a-4c1e-9d2a-1f2e3d4c5b6a';
const B = '1c8d2a6f-4d2b-4d2f-8e3b-2a3f4e5d6c7b';
const pane = (id, sessionId) => ({ kind: 'pane', id, sessionId });
const tree = (a, b) => ({ kind: 'split', dir: 'row', ratio: 0.3, a: pane('p1', a), b: { kind: 'split', dir: 'col', ratio: 0.7, a: pane('p2', b), b: pane('p3', null) } });

function setup(files) {
  const dataDir = tmpDir();
  const at = (rel) => path.join(dataDir, 'layouts', rel);
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(at(rel)), { recursive: true });
    fs.writeFileSync(at(rel), typeof body === 'string' ? body : JSON.stringify(body));
  }
  const lines = { log: [], warn: [] };
  const log = { log: (m) => lines.log.push(m), warn: (m) => lines.warn.push(m) };
  return { dataDir, at, lines, run: () => migrateLayoutShellIds({ dataDir, log }), store: createLayoutStore(dataDir) };
}

test('old layouts of main checkouts and worktrees load afterwards, with panes, splits and ratios intact', async () => {
  const s = setup({ 'alpha/main.json': tree(A, B), 'alpha/worktrees/feat.json': tree(null, A), 'beta/worktrees/x.json': pane('p', B) });
  s.run();
  assert.deepEqual(await s.store.get({ project: 'alpha', worktree: null }), tree('0b7c1f5e', '1c8d2a6f'));
  assert.deepEqual(await s.store.get({ project: 'alpha', worktree: 'feat' }), tree(null, '0b7c1f5e'));
  assert.deepEqual(await s.store.get({ project: 'beta', worktree: 'x' }), pane('p', '1c8d2a6f'));
  assert.deepEqual(fs.readdirSync(s.at('alpha')).sort(), ['main.json', 'worktrees'], 'no temp file is left behind');
});

test('a second run, a layout with short ids and an absent store write nothing', () => {
  const s = setup({ 'alpha/main.json': tree(A, B), 'beta/main.json': 'null', 'gamma/main.json': `${JSON.stringify(tree('0b7c1f5e', null))}\n` });
  s.run();
  assert.equal(s.lines.log.length, 1);
  const write = mock.method(fs, 'writeFileSync');
  try {
    s.run();
    setup({}).run();
    assert.equal(write.mock.callCount(), 0);
  } finally { write.mock.restore(); }
  assert.equal(s.lines.log.length, 1);
  assert.ok(fs.readFileSync(s.at('gamma/main.json'), 'utf8').endsWith('\n'));
});

// Invariant: only files the layout store reads are touched.
test('files directly under layouts/ and others beside a layout stay as they are, without a warning', () => {
  const others = { 'alpha.json': pane('p', A), 'main.json': pane('p', B), 'broken.json': '{', 'alpha/other.json': pane('p', A), 'alpha/worktrees/feat.json.1.tmp': pane('p', A) };
  const s = setup(others);
  s.run();
  for (const [rel, body] of Object.entries(others)) assert.equal(fs.readFileSync(s.at(rel), 'utf8'), typeof body === 'string' ? body : JSON.stringify(body), rel);
  assert.deepEqual(s.lines, { log: [], warn: [] });
});

test('an unparsable file is kept and named in a warning, and the others are still migrated', async () => {
  const s = setup({ 'alpha/main.json': `{"sessionId":"${A}"`, 'beta/main.json': pane('p', B) });
  s.run();
  assert.equal(fs.readFileSync(s.at('alpha/main.json'), 'utf8'), `{"sessionId":"${A}"`);
  assert.equal(s.lines.warn.length, 1);
  assert.ok(s.lines.warn[0].includes(s.at('alpha/main.json')));
  assert.deepEqual(await s.store.get({ project: 'beta', worktree: null }), pane('p', '1c8d2a6f'));
});

test('a failed write throws naming the file, and leaves the old layout and no temp file', () => {
  const s = setup({ 'alpha/main.json': pane('p', A) });
  const rename = mock.method(fs, 'renameSync', () => { throw Object.assign(new Error('injected'), { code: 'EIO' }); });
  try {
    assert.throws(s.run, (e) => e.message.includes(s.at('alpha/main.json')) && /injected/.test(e.message));
  } finally { rename.mock.restore(); }
  assert.deepEqual(JSON.parse(fs.readFileSync(s.at('alpha/main.json'), 'utf8')), pane('p', A));
  assert.deepEqual(fs.readdirSync(s.at('alpha')), ['main.json']);
});
