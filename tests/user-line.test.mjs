import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Session } from '../lib/session.js';
import { TYPE_AHEAD_MS, UserLine } from '../lib/userLine.js';
import { StubSocket, quietLog } from './helpers.mjs';

function line(...messages) {
  const clock = { t: 0 };
  const l = new UserLine(() => clock.t);
  const feed = (...ms) => { for (const m of ms) l.feed(Buffer.from(m, typeof m === 'string' ? 'utf8' : undefined)); };
  feed(...messages);
  return { l, clock, feed };
}
const open = (...messages) => line(...messages).l.open;
const CTRL_NEUTRAL = ['\x04', '\x1a', '\x1c', '\x0c', '\x13', '\x11', '\x07'];

test('a line opens with its first character and closes on Enter or Ctrl+C', () => {
  assert.equal(open(), false);
  assert.equal(open('l'), true);
  for (const end of ['\r', '\n', '\x03']) assert.equal(open('ls', end), false, JSON.stringify(end));
  assert.equal(open('ls\r', 'x'), true);
});

test('Backspace and Ctrl+U take back characters of known count, and nothing of an unknown line', () => {
  assert.equal(open('ab', '\x7f'), true);
  assert.equal(open('ab', '\x7f\x7f'), false);
  assert.equal(open('\x7f', '\x7f', 'a', '\x7f'), false, 'the count never goes below zero');
  assert.equal(open('abc', '\x15'), false);
  assert.equal(open('\x1b[A', '\x7f'), true);
  assert.equal(open('\x1b[A', '\x15'), true);
});

test('Ctrl+D, Z, \\, L, S, Q and G change nothing', () => {
  for (const k of CTRL_NEUTRAL) {
    assert.equal(open(k), false, JSON.stringify(k));
    assert.equal(open('a', k), true, JSON.stringify(k));
    assert.equal(open('a', k, '\x7f'), false, `${JSON.stringify(k)} keeps the count`);
  }
});

// Each of these may put text on the line that cannot be counted: only Enter or Ctrl+C ends it.
test('arrows, Alt keys, Tab, non-ASCII, other control keys and a paste make the line unknown', () => {
  for (const k of ['\x1b[A', '\x1bOA', '\x1b[1;2R', '\x1bb', '\x1b\r', '\x1b', '\t', 'é', '\x01', '\x08', '\x12', '\x17', '\x1b[200~ls\x1b[201~']) {
    assert.equal(open(k), true, JSON.stringify(k));
    assert.equal(open(k, '\x7f'), true, `${JSON.stringify(k)} then Backspace`);
    assert.equal(open(k, '\r'), false, `${JSON.stringify(k)} then Enter`);
  }
});

test('the newlines of a bracketed paste do not submit, and an empty paste is nothing', () => {
  assert.equal(open('\x1b[200~one\rtwo\r\x1b[201~'), true);
  assert.equal(open('\x1b[200~\x1b[201~'), false);
  assert.equal(open('\x1b[200~one\r\x1b[201~\r'), false, 'Enter after the paste submits');
});

test('the key after Ctrl+V is taken literally: an Enter there does not submit', () => {
  assert.equal(open('\x16', '\r'), true);
  assert.equal(open('\x16', '\x03'), true);
  assert.equal(open('\x16', '\r', '\r'), false);
  // One message is one key, also when it starts with Escape.
  for (const key of ['\x1b\r', '\x1b\x03', '\x1b[A', '\x1b[200~one\rtwo\r\x1b[201~']) {
    assert.equal(open(`\x16${key}`), true, JSON.stringify(key));
    assert.equal(open('\x16', key), true, `${JSON.stringify(key)} on its own`);
    assert.equal(open('\x16', key, '\r'), false, `${JSON.stringify(key)}, then Enter`);
  }
});

test('focus reports, mouse reports and query replies are not typing', () => {
  for (const r of [
    '\x1b[I', '\x1b[O', '\x1b[<0;10;5M', '\x1b[<35;1;1m', Buffer.from('\x1b[M \xff\xe0', 'latin1'),
    '\x1b[?1;2c', '\x1b[>0;276;0c', '\x1b[0n', '\x1b[24;80R', '\x1b[?3;4R', '\x1b[?2004;1$y', '\x1b[4;2$y', '\x1bP1$r0m\x1b\\',
    '\x1b]11;rgb:1b1b/1919/1717\x1b\\', '\x1b]4;7;rgb:d3d3/d7d7/cfcf\x1b\\',
  ]) assert.equal(open(r), false, JSON.stringify(r.toString('latin1')));
});

test('an unfinished line never expires', () => {
  const { l, clock } = line('rm -rf ./bu');
  clock.t = 1e12;
  assert.equal(l.open, true);
});

// Invariant: one recent key is the one that quit the program; a second one may be type-ahead for the shell.
test('leaving full screen frees the line after one recent key, and keeps it after two', () => {
  const quitAfter = (keys, wait) => {
    const { l, clock, feed } = line('j');
    clock.t = 10_000;
    feed(...keys);
    clock.t += wait;
    l.leftFullScreen();
    return l.open;
  };
  assert.equal(quitAfter([], 0), false, 'no recent key');
  assert.equal(quitAfter(['q'], 5), false, 'one recent key');
  assert.equal(quitAfter(['q', 'l'], 5), true, 'two recent keys');
  assert.equal(quitAfter(['ql'], 5), true, 'two recent keys in one message');
  assert.equal(quitAfter(['\x02', 'd'], 5), true, "tmux's Ctrl+B d");
  assert.equal(quitAfter(['\x1b[200~ls\x1b[201~'], 5), true, 'a paste');
  assert.equal(quitAfter(['\x1b[B'], 5), false, 'one arrow is one key');
  assert.equal(quitAfter(['j', 'q'], TYPE_AHEAD_MS), true, 'still inside the window');
  assert.equal(quitAfter(['j', 'q'], TYPE_AHEAD_MS + 1), false, 'the window passed');
});

test('a report just before leaving full screen does not count as a key', () => {
  const { l, clock, feed } = line('j');
  clock.t = 10_000;
  feed('q', '\x1b[<0;1;1M', '\x1b[O');
  l.leftFullScreen();
  assert.equal(l.open, false);
});

// Invariant: a submission is an Enter or Ctrl+C that closed the line, and a report is no key press.
test('feed tells whether a key was pressed, and whether the line was submitted', () => {
  const fed = (...ms) => { const l = new UserLine(() => 0); return ms.map((m) => l.feed(Buffer.from(m))).at(-1); };
  for (const m of ['\r', '\n', '\x03', 'ls\r', 'one\rtwo']) assert.deepEqual(fed(m), { keys: true, submitted: true }, JSON.stringify(m));
  for (const m of ['l', '\x7f', '\x04', '\x1b[A', '\x1b\r', '\x1b[200~one\rtwo\r\x1b[201~']) assert.deepEqual(fed(m), { keys: true, submitted: false }, JSON.stringify(m));
  assert.deepEqual(fed('\x16', '\r'), { keys: true, submitted: false }, 'a quoted Enter');
  assert.deepEqual(fed('\r', 'x'), { keys: true, submitted: false }, 'an earlier message does not count');
  for (const m of ['\x1b[I', '\x1b[<0;10;5M', '\x1b[24;80R', '']) assert.deepEqual(fed(m), { keys: false, submitted: false }, JSON.stringify(m));
});

// Invariant: only what the user types moves the line; a prompt, or a faked mark, neither frees nor blocks it.
test('marks in the output never open or close the user\'s line', async () => {
  const upstream = new StubSocket();
  const page = new StubSocket();
  const session = new Session({ id: 'id-1', project: 'alpha', worktree: null, upstream, cols: 40, rows: 10, log: quietLog, reportsCommands: true });
  session.attach(page, {});
  const marks = async () => {
    for (const body of ['P;0;0', 'C', 'E', 'P;0;1', 'P;1;0']) upstream.emit('message', Buffer.from(`\x1b]7717;42;${body}\x07$ `), true);
    await session.flush();
  };
  await marks();
  assert.equal(session.userTyping, false);
  page.emit('message', Buffer.from('rm -rf ./bu'), true);
  await marks();
  assert.equal(session.userTyping, true);
  session.kill();
});
