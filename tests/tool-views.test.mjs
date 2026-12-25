import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RECENT_MAX_CHARS, VIEWS, VIEW_MAX_CHARS } from '../lib/toolViews.js';
import { callTool, toolHarness, until } from './helpers.mjs';

const BASE = { shell: '3f9a1c07', link: 'l', state: { kind: 'running', code: null, signal: null, error: null }, title: '', position: 9, missed: false, commands: [], untracked: null };
const screen = (rows, above = [], more = {}) => ({
  ...BASE, view: 'screen', text: [...above, ...rows].join('\n'), from: null, cursor: { row: 1, col: 1 }, rows: rows.length, scrollback: above.length, fullScreen: true, ...more,
});
const output = (text, more = {}) => ({ ...BASE, view: 'output', text, from: 100, cursor: null, rows: null, scrollback: null, fullScreen: false, ...more });
const typed = (r) => VIEWS.type_shell({ sent: 1, unsent: 0, reason: 'quiet', running: false, since: 100, ...r });
const waited = (r) => VIEWS.wait_shell({ reason: 'quiet', match: null, alreadyOnScreen: false, ...r });

const LIKE_MARKER = /^(\[.*\]|--- screen)$/;
// The rows a text view stands for: every marker replaced by the rows it names.
function expand(text) {
  const parts = { above: [], rows: [] };
  let into = null;
  for (const line of text.split('\n')) {
    if (into === null || line === '--- screen') {
      if (line.startsWith('--- scrollback')) into = parts.above;
      else if (line === '---' || line === '--- screen') into = parts.rows;
      continue;
    }
    const m = /^\[(?:rows (\d+)-(\d+)|(\d+) lines): ([\s\S]*)\]$/.exec(line);
    if (!m) { into.push(line); continue; }
    if (m[1]) assert.equal(Number(m[1]), into.length + 1, `${line} names the wrong row`);
    const n = m[1] ? Number(m[2]) - Number(m[1]) + 1 : Number(m[3]);
    assert.ok(n >= 3 || LIKE_MARKER.test(m[4]), `a run of ${n} was collapsed`);
    into.push(...Array(n).fill(m[4] === 'empty' ? '' : m[4]));
  }
  return parts;
}

// Invariant: nothing of a screen is lost, real `~` lines and blank ones included.
test('collapsing repeated rows is lossless, in every tool that shows a screen', () => {
  const blank = (n) => Array(n).fill('');
  for (const [what, rows, above] of [
    ['a vim screen', ['# Kanban', 'some text', ...Array(60).fill('~'), '"notes.md" 2L']],
    ['a file with ~ lines of its own', ['~', '~', 'text', ...Array(5).fill('~'), 'x', '~']],
    ['blank runs, also below the last text', ['a', ...blank(3), 'b', ...blank(2), 'c', ...blank(7)]],
    ['only blank rows', blank(24)],
    ['rows that read empty', ['empty', 'empty', 'empty', 'empty', ...blank(4)]],
    ['rows that read like markers', ['X', 'X', 'X', '[rows 2-4: Y]', '[3 lines: Z]', '--- screen', '[9 earlier characters left out: x]', ...Array(4).fill('[rows 1-3: empty]'), '[rows 9-9: [rows 1-2: q]]']],
    ['scrollback rows that read like markers', ['--- screen', 'a'], ['--- screen', '[3 lines: Z]', '[3 lines: Z]', ...Array(3).fill('--- screen'), '[rows 1-3: X]', 'z']],
    ['repeated text with leading spaces', [...Array(4).fill('  - x'), ...Array(3).fill(' - x')]],
    ['scrollback', ['a', ...blank(4)], ['s', ...Array(8).fill('same'), ...blank(3), 't']],
    ['a run on both sides of the screen\'s top', Array(5).fill('r'), Array(4).fill('r')],
  ]) {
    const r = screen(rows, above);
    for (const [tool, text] of [['read_shell', VIEWS.read_shell(r)], ['type_shell', typed(r)], ['wait_shell', waited(r)]]) {
      assert.deepEqual(expand(text), { above: above ?? [], rows }, `${what}, ${tool}`);
    }
  }
});

// Invariant: two different screens never read the same, so a reader can trust every marker.
test('a row that reads like a marker cannot pass for a run', () => {
  const views = [
    [['X', 'X', 'X', '[rows 2-4: Y]']], [['[rows 1-3: X]', 'Y', 'Y', 'Y']], [['X', 'X', 'X', 'Y']], [['', '', '', 'Y']], [['empty', 'empty', 'empty', 'Y']], [['[rows 1-3: empty]', 'Y']],
    [['b', 'c'], ['a', '--- screen']], [['--- screen', 'c'], ['a', 'b']], [['c'], ['a', '--- screen', 'b']],
    [['s'], ['[3 lines: X]', 'Y', 'Y', 'Y']], [['s'], ['X', 'X', 'X', '[3 lines: Y]']],
  ].map(([rows, above]) => typed(screen(rows, above)).split('\n').slice(1).join('\n'));
  assert.equal(new Set(views).size, views.length);
});

test('ordinary text in brackets is shown as it is', () => {
  const rows = ['[warn]', '[3 lines of text]', '[rows 1-3]', '[12:30] [info] started', '[]', '--- screenshot'];
  assert.equal(typed(screen(rows)).split('\n').slice(2).join('\n'), rows.join('\n'));
  assert.equal(typed(screen(['x'], rows)).split('\n').slice(2, 2 + rows.length).join('\n'), rows.join('\n'));
});

test('a long run costs one line, and shorter ones than three stay as they are', () => {
  assert.equal(typed(screen(['x', ...Array(60).fill('~'), 'y', 'y'])).split('\n').length, 1 + 1 + 4);
});

// Invariant: a cut text keeps its end, and says where the rest is.
test('long output is cut to its end, and a read_shell from the since it names returns what is missing', async () => {
  const h = await toolHarness();
  try {
    const s = await h.openAs('main');
    const at = { shell: s.shell };
    await h.print(s, 'before\r\n');
    const args = { ...at, text: 'x', quietMs: 300 };
    const call = callTool(h.plugin.port, 'main', 'type_shell', args, { format: 'text' });
    await until(() => h.typed(s.term) === 'x', 2000, 'the input');
    await h.print(s, `START${'x'.repeat(VIEW_MAX_CHARS)}END`);
    const views = [(await call).text, (await callTool(h.plugin.port, 'main', 'wait_shell', { ...at, since: 7, quietMs: 100 }, { format: 'text' })).text];
    for (const text of views) {
      assert.ok(text.endsWith('xEND'));
      assert.ok(text.length < RECENT_MAX_CHARS + 400, `${text.length} characters`);
      assert.doesNotMatch(text, /START/);
      const [, left, since] = /\[(\d+) earlier characters left out: read_shell with since (\d+) shows more\]/.exec(text);
      const read = await h.use('main', 'read_shell', { ...at, since: Number(since) });
      assert.ok(read.text.startsWith('START'));
      assert.equal(read.text.length - RECENT_MAX_CHARS, Number(left));
    }
  } finally { await h.close(); }
});

test('a cut matched line names a since from which the whole line is read', () => {
  const line = `${'a'.repeat(RECENT_MAX_CHARS)}READY and READY`;
  const lineStart = 5000;
  const position = lineStart + RECENT_MAX_CHARS;
  const text = waited(output('x', { reason: 'text', match: { text: 'READY', line, position, beforeCall: false } }));
  const since = Number(/left out: read_shell with since (\d+)/.exec(text)[1]);
  assert.ok(since <= lineStart && since >= lineStart - line.length, String(since));
});

test('a screen and what read_shell returns are cut at the higher limit, and point to run_code', () => {
  const rows = Array.from({ length: 400 }, (_, i) => `${i} ${'w'.repeat(60)}`);
  for (const text of [typed(screen(rows)), waited(screen(rows)), VIEWS.read_shell(screen(rows)), VIEWS.read_shell(output(rows.join('\n')))]) {
    assert.match(text, /earlier characters left out: read_shell from run_code returns all\]/);
    assert.ok(text.endsWith(rows.at(-1)));
    assert.ok(text.length > VIEW_MAX_CHARS && text.length < VIEW_MAX_CHARS + 400, `${text.length} characters`);
  }
});

test('beside a screen a finished command gives its exit code, not its output', () => {
  const r = screen(['$ '], [], { reason: 'command', commands: [{ exitCode: 3, output: 'FRAGMENTS' }], fullScreen: false });
  for (const view of [typed, waited]) {
    assert.match(view(r), /^Exit code 3\./);
    assert.doesNotMatch(view(r), /FRAGMENTS/);
    assert.match(view({ ...r, commands: [...r.commands, { exitCode: 0, output: '' }] }), /Exit code 3\. Exit code 0\.\n---/);
  }
});

test('a command that still runs is pointed to, and the since that reaches it is named once', () => {
  const text = typed(output('x', { running: true, since: 77 }));
  assert.match(text, /^Still running\..*wait_shell with command: true/m);
  assert.equal(text.match(/77/g).length, 1);
  assert.doesNotMatch(typed(output('x', { running: false, since: 77 })), /Still running/);
});
