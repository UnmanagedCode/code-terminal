import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REPORT_ITEMS_MAX, endedBlock, messageText, newsBlock } from '../lib/observerMessages.js';
import { OutputLog } from '../lib/outputLog.js';
import { rig } from './observerRig.mjs';

const RUNNING = { kind: 'running' };
const FRAGMENTS = ' Part of it was drawn by a full-screen program and reads as fragments.';
function shell(text, more = {}) {
  const output = new OutputLog();
  output.append(Buffer.from(text));
  return { id: 'abcd', name: null, title: '', access: 'type', state: RUNNING, output, ...more };
}

test('a message says that it consumed nothing, then each block', () => {
  assert.equal(messageText(['one', 'two']),
    'Automatic message from Code Terminal, not from the user. It consumed nothing: read_shell with since and until returns the output at the positions below.\n\none\n\ntwo');
});

test('new output is named by its ranges, with the name given to the shell and not its title', () => {
  const session = shell('x'.repeat(200), { name: 'dev server', title: 'npm' });
  assert.equal(newsBlock({ session, gaps: [[0, 40], [100, 120]], commands: [] }), 'Shell `abcd` (dev server): new output at positions 0 to 40, 100 to 120.');
});

test('finished commands come with their exit codes, their ranges and all new output', () => {
  const session = shell('x'.repeat(20), { name: 'dev server' });
  const commands = [{ exitCode: 0, from: 4, to: 9 }, { exitCode: 1, from: 15, to: 20 }];
  assert.equal(newsBlock({ session, gaps: [[0, 20]], commands }),
    'Shell `abcd` (dev server): 2 commands finished.\nExit code 0, output at positions 4 to 9.\nExit code 1, output at positions 15 to 20.\nAll new output: positions 0 to 20.');
  assert.equal(newsBlock({ session, gaps: [], commands: commands.slice(1) }),
    'Shell `abcd` (dev server): 1 command finished.\nExit code 1, output at positions 15 to 20.\nNo new output.');
});

test('a full-screen program that shows is its screen, with the output before it when there is some', () => {
  const session = shell('FATAL\n\x1b[?1049hfrags', { name: 'dev server' });
  const hint = (at) => `Shell \`abcd\` (dev server): a full-screen program has new output at positions ${at}. That reads as fragments: read_shell without since returns its screen while it shows.`;
  assert.equal(newsBlock({ session, gaps: [], commands: [], screenGaps: [[6, 11]] }), hint('6 to 11'));
  assert.equal(newsBlock({ session, gaps: [[0, 6]], commands: [], screenGaps: [[6, 11]] }), `${hint('6 to 11')}\nNew output before it: positions 0 to 6.`);
});

// Invariant: a list of ranges says so when a full-screen program printed part of it, after a quit and after a crash, and not otherwise.
test('ranges a full-screen program printed part of are said to read as fragments', () => {
  const quit = shell('before\n\x1b[?1049hfrags\x1b[?1049lafter\n');
  const crashed = shell('before\n\x1b[?1049hfrags');
  crashed.output.promptShown();
  crashed.output.append(Buffer.from('after\n'));
  for (const session of [quit, crashed]) {
    const block = (gaps) => newsBlock({ session, gaps, commands: [] });
    assert.equal(block([[0, 18]]), `Shell \`abcd\`: new output at positions 0 to 18.${FRAGMENTS}`);
    assert.equal(block([[0, 7], [12, 18]]), 'Shell `abcd`: new output at positions 0 to 7, 12 to 18.');
    const commands = [{ exitCode: 0, from: 7, to: 18 }];
    assert.ok(newsBlock({ session, gaps: [[0, 18]], commands }).endsWith(`All new output: positions 0 to 18.${FRAGMENTS}`));
    assert.ok(endedBlock({ why: 'ended', session: { ...session, state: { kind: 'exited', code: 0 } }, gaps: [[0, 18]], commands: [], closed: false }).endsWith(FRAGMENTS));
  }
});

// Invariant: no list in a message grows with the output: the newest entries are listed, the earlier ones named as one.
test('long lists of exit codes and ranges are bounded', () => {
  const session = shell('x'.repeat(1000));
  const n = REPORT_ITEMS_MAX + 3;
  // Each command's exit code is its place in the order, so the listed ones can be told apart.
  const commands = Array.from({ length: n }, (_, i) => ({ exitCode: i, from: i, to: i + 1 }));
  const gaps = Array.from({ length: n }, (_, i) => [i * 10, i * 10 + 5]);
  const text = newsBlock({ session, gaps, commands });
  assert.deepEqual([...text.matchAll(/^Exit code (\d+),/gm)].map((m) => Number(m[1])), commands.slice(3).map((c) => c.exitCode));
  assert.match(text, /^Exit codes of 3 earlier commands left out, at positions 0 to 3\.$/m);
  const listed = gaps.slice(3).map(([from, to]) => `${from} to ${to}`).join(', ');
  assert.ok(text.endsWith(`\nAll new output: positions 0 to 25 (in part), ${listed}.`), text);
  const screen = newsBlock({ session, gaps: [], commands: [], screenGaps: gaps });
  assert.ok(screen.includes(`: a full-screen program has new output at positions 0 to 25 (in part), ${listed}. That reads`), screen);
});

test('every ending has its block', () => {
  const session = shell('left\n', { name: 'dev server', state: { kind: 'exited', code: 0, signal: null } });
  const ending = { session, gaps: [[0, 5]], commands: [], position: 0, closed: false };
  const head = 'Shell `abcd` has ended: exited (code 0). Your observing ended with it.';
  const commands = [{ exitCode: 2, from: 0, to: 5 }];
  const exit = 'Exit code 2, output at positions 0 to 5.';
  assert.equal(endedBlock({ ...ending, why: 'stopped', position: 3 }), 'Shell `abcd`: the user stopped your observing. Output after position 3 was not reported.');
  assert.equal(endedBlock({ ...ending, why: 'private' }), 'Shell `abcd` is private now, which ended your observing.');
  assert.equal(endedBlock({ ...ending, why: 'unsupported' }), 'Shell `abcd` cannot report finished commands, which ended your observing. wake: "output" works in it.');
  assert.equal(endedBlock({ ...ending, why: 'ended' }), `${head}\nAll new output: positions 0 to 5.`);
  assert.equal(endedBlock({ ...ending, why: 'ended', gaps: [], commands }), `${head}\n${exit}\nNo new output.`);
  assert.equal(endedBlock({ ...ending, why: 'ended', commands, closed: true }), `${head}\n${exit}\nIt was closed: output you have not read is gone.`);
});

// Invariant: a private shell's ending gives no name, positions or exit codes.
test('nothing about a shell that is private by the time its ending is told', () => {
  const session = shell('secret\n', { name: 'secret name', access: 'private', state: { kind: 'exited', code: 0, signal: null } });
  const ending = { session, gaps: [[0, 7]], commands: [{ exitCode: 9, from: 0, to: 7 }], position: 0 };
  for (const closed of [false, true]) {
    assert.equal(endedBlock({ ...ending, why: 'ended', closed }), 'Shell `abcd` has ended: exited (code 0). Your observing ended with it.');
  }
  assert.equal(endedBlock({ ...ending, why: 'private', closed: false }), 'Shell `abcd` is private now, which ended your observing.');
});

// Invariant: the position named to a stopped observer is where what it was told ends, or the shell's end when it was told all.
test('a user\'s stop names the position up to which output was reported', async () => {
  for (const [more, at] of [['later\n', 5], ['', 5]]) {
    const r = rig();
    const s = r.shell('s1', { marks: false });
    r.observe(s, { wake: 'output', quietMs: 10 });
    await s.print('told\n');
    await r.advance(10);
    await r.idle();
    assert.equal(r.messages().length, 1);
    await r.turn();
    await s.print(more);
    r.observers.userStop('s1', 'obs');
    await r.idle();
    assert.match(r.messages()[0], new RegExp(`the user stopped your observing\\. Output after position ${at} was not reported\\.`), JSON.stringify(more));
  }
});
