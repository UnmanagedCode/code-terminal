import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REPORT_ITEMS_MAX, REPORT_TAIL_CHARS, endedBlock, newsBlock, screenNews } from '../lib/observerMessages.js';
import { OutputLog } from '../lib/outputLog.js';
import { RECENT_MAX_CHARS } from '../lib/toolViews.js';
import { rig } from './observerRig.mjs';

const RUNNING = { kind: 'running' };
function shell(text, more = {}) {
  const output = new OutputLog();
  output.append(Buffer.from(text));
  return { id: 'abcd', name: null, title: '', access: 'type', state: RUNNING, output, ...more };
}
// What follows each `---` line, up to the next line of the message's own.
const shownTexts = (text) => text.split(/^---\n/m).slice(1).map((part) => part.replace(/\nPositions \d[^\n]*$/, ''));
const lines = (n, width = 20) => Array.from({ length: n }, (_, i) => `${i}`.padEnd(width - 1, '.') + '\n').join('');

test('up to RECENT_MAX_CHARS the new output is whole', () => {
  const session = shell(lines(RECENT_MAX_CHARS / 20), { name: 'dev server', title: 'npm' });
  const { text, shown } = newsBlock({ session, gaps: [[0, session.output.end]], commands: [] });
  assert.equal(text, `Shell \`abcd\` (dev server · npm), running: new output.\nPositions 0 to ${RECENT_MAX_CHARS}:\n---\n${session.output.read(0).text}`);
  assert.deepEqual(shown, [[0, RECENT_MAX_CHARS]]);
});

// Invariant: above the limit only the last lines show, and the ranges named are exactly what is and is not shown.
test('above the limit the last lines, from a line start, with what is left out', () => {
  const session = shell(lines(500));
  const { end } = session.output;
  const { text, shown } = newsBlock({ session, gaps: [[10, end]], commands: [] });
  const [[from, to]] = shown;
  assert.equal(to, end);
  assert.ok(end - from <= REPORT_TAIL_CHARS && end - from > REPORT_TAIL_CHARS - 20, String(end - from));
  assert.equal(from % 20, 0, 'a line start');
  assert.ok(text.includes(`Positions 10 to ${end}, ${end - 10} characters. Not shown: 10 to ${from}. The last lines:\n---\n`), text);
  assert.deepEqual(shownTexts(text), [session.output.read(from).text]);
});

test('a last line longer than the tail is cut inside it', () => {
  const session = shell('x'.repeat(10_000));
  assert.deepEqual(newsBlock({ session, gaps: [[0, 10_000]], commands: [] }).shown, [[10_000 - REPORT_TAIL_CHARS, 10_000]]);
});

test('each gap has its own block; over the limit only the last gap\'s end shows', () => {
  const session = shell(lines(1000));
  const short = newsBlock({ session, gaps: [[0, 40], [100, 120]], commands: [] });
  assert.ok(short.text.includes('Positions 0 to 40:\n---\n') && short.text.includes('Positions 100 to 120:\n---\n'), short.text);
  assert.deepEqual(short.shown, [[0, 40], [100, 120]]);
  const long = newsBlock({ session, gaps: [[0, 40], [100, 8000], [9000, 9040]], commands: [] });
  assert.ok(long.text.includes(`Positions 0 to 9040, ${40 + 7900 + 40} characters. Not shown: 0 to 40, 100 to 8000. The last lines:`), long.text);
  assert.deepEqual(long.shown, [[9000, 9040]]);
  assert.deepEqual(shownTexts(long.text), [session.output.read(9000, 9040).text]);
});

test('finished commands come with their exit codes and ranges', () => {
  const session = shell('aaaa\nbbbb\n');
  const commands = [{ exitCode: 0, from: 0, to: 5 }, { exitCode: 1, from: 5, to: 10 }];
  assert.equal(newsBlock({ session, gaps: [[0, 10]], commands }).text,
    'Shell `abcd`, running: 2 commands finished.\nExit code 0, output at positions 0 to 5.\nExit code 1, output at positions 5 to 10.\nPositions 0 to 10:\n---\naaaa\nbbbb\n');
  assert.equal(newsBlock({ session, gaps: [], commands: commands.slice(1) }).text,
    'Shell `abcd`, running: 1 command finished.\nExit code 1, output at positions 5 to 10.\nNo other new output.');
});

test('a full-screen program is its screen, consumed only when it is whole', () => {
  const session = shell('\x1b[?1049hfrags');
  const screen = { text: 'top\nrow', scrollback: 0 };
  const view = { session, screen, from: 0, position: 5, gaps: [] };
  assert.deepEqual(screenNews(view), {
    text: 'Shell `abcd`, running: full-screen program. Its screen at position 5:\n---\ntop\nrow', shown: [[0, 5]],
  });
  const large = { text: Array.from({ length: 400 }, (_, i) => `${i}`.padEnd(80, '.')).join('\n'), scrollback: 0 };
  assert.deepEqual(screenNews({ ...view, screen: large }).shown, []);
});

// Invariant: a screen covers only what was printed since its program went full-screen; what came before is shown with it.
test('output printed before the switch comes with the screen', () => {
  const session = shell('FATAL\n\x1b[?1049hfrags');
  const from = session.output.screenFrom(session.output.end);
  assert.equal(from, 6);
  assert.deepEqual(screenNews({ session, screen: { text: 'editor', scrollback: 0 }, from, position: 11, gaps: [[0, from]] }), {
    text: 'Shell `abcd`, running: full-screen program.\nPositions 0 to 6:\n---\nFATAL\n\nIts screen at position 11:\n---\neditor', shown: [[0, 6], [6, 11]],
  });
});

// Invariant: what a full-screen program printed is named by its range, never shown as output, and not consumed.
test('a finished full-screen program is named, not quoted', () => {
  const session = shell('before\n\x1b[?1049hfrags\x1b[?1049lafter\n');
  const { text, shown } = newsBlock({ session, gaps: [[0, session.output.end]], commands: [] });
  assert.equal(text, 'Shell `abcd`, running: new output.\nPositions 0 to 7:\n---\nbefore\n\nPositions 7 to 12: a full-screen program ran.\nPositions 12 to 18:\n---\nafter\n');
  assert.deepEqual(shown, [[0, 7], [12, 18]]);
  // What a screen already covered is in no gap, so only the rest is named.
  assert.match(newsBlock({ session, gaps: [[9, session.output.end]], commands: [] }).text, /\nPositions 9 to 12: a full-screen program ran\.\n/);
});

// Invariant: no list in a report grows with the output: it says what it left out, and between which positions.
test('long lists of exit codes and full-screen programs are bounded', () => {
  const session = shell('a\n\x1b[?1049hx\x1b[?1049l'.repeat(3000));
  const commands = Array.from({ length: 3000 }, (_, i) => ({ exitCode: 0, from: i * 3, to: i * 3 + 3 }));
  const { text } = newsBlock({ session, gaps: [[0, session.output.end]], commands });
  assert.ok(text.includes(`Exit codes of ${3000 - REPORT_ITEMS_MAX} earlier commands left out, at positions 0 to ${(3000 - REPORT_ITEMS_MAX) * 3}.`), text.slice(0, 500));
  assert.ok(text.includes(`${3000 - REPORT_ITEMS_MAX} full-screen programs ran between positions 2 and `), text.slice(0, 5000));
  assert.ok(text.length < 4 * RECENT_MAX_CHARS, String(text.length));
});

// Invariant: past the cap the newest commands are the ones listed; the earlier ones are counted with their positions, not listed.
test('a message over the cap lists the newest commands and names the earlier ones as left out', () => {
  const session = shell('x'.repeat(10));
  const n = REPORT_ITEMS_MAX + 3;
  // Each command's exit code is its place in the order, so the listed ones can be told apart.
  const commands = Array.from({ length: n }, (_, i) => ({ exitCode: i, from: i, to: i + 1 }));
  const { text } = newsBlock({ session, gaps: [], commands });
  assert.deepEqual([...text.matchAll(/^Exit code (\d+),/gm)].map((m) => Number(m[1])), commands.slice(3).map((c) => c.exitCode));
  assert.match(text, /^Exit codes of 3 earlier commands left out, at positions 0 to 3\.$/m);
});

test('every ending has its block', () => {
  const session = shell('left\n', { state: { kind: 'exited', code: 0, signal: null } });
  const ending = { session, gaps: [[0, 5]], commands: [], position: 0, closed: false };
  assert.equal(endedBlock({ ...ending, why: 'stopped', position: 3 }), 'Shell `abcd`: the user stopped your observing. Output after position 3 was not reported.');
  assert.equal(endedBlock({ ...ending, why: 'private' }), 'Shell `abcd` is private now, which ended your observing.');
  assert.equal(endedBlock({ ...ending, why: 'unsupported' }), 'Shell `abcd` cannot report finished commands, which ended your observing. wake: "output" works in it.');
  assert.equal(endedBlock({ ...ending, why: 'ended' }), 'Shell `abcd` has ended: exited (code 0). Your observing ended with it.\nPositions 0 to 5:\n---\nleft\n');
  assert.equal(endedBlock({ ...ending, why: 'ended', gaps: [], commands: [{ exitCode: 2, from: 0, to: 5 }] }),
    'Shell `abcd` has ended: exited (code 0). Your observing ended with it.\nExit code 2, output at positions 0 to 5.\nNo other new output.');
  const long = shell(lines(500), { state: session.state });
  const closed = endedBlock({ ...ending, why: 'ended', session: long, gaps: [[0, long.output.end]], closed: true });
  assert.match(closed, /Not shown: 0 to \d+, discarded with the shell\. The last lines:/);
});

// Invariant: a private shell gives no text, whatever ended the observing.
test('no shell text once the shell is private', () => {
  const session = shell('secret\n', { name: 'secret name', access: 'private', state: { kind: 'exited', code: 0, signal: null } });
  for (const why of ['stopped', 'private', 'ended', 'unsupported']) {
    assert.doesNotMatch(endedBlock({ why, session, gaps: [[0, 7]], commands: [], position: 0, closed: false }), /secret/, why);
  }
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
