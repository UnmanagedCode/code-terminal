import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CommandTracker, FIRST_PROMPT_MS, NOT_STARTED_MS, RECORDS_MAX, SETTLE_MS, SPLIT_GRACE_MS,
} from '../lib/commandTracker.js';
import { LOG_MAX_CHARS, OutputLog } from '../lib/outputLog.js';

const KEY = { keys: true, submitted: false };
const ENTER = { keys: true, submitted: true };

// A tracker on a hand-driven clock, with an output log the test prints to.
function setup({ reportsCommands = true, id = '42' } = {}) {
  const s = { t: 0, log: new OutputLog() };
  const tracker = new CommandTracker({ reportsCommands, now: () => s.t, lastBreak: () => s.log.lastBreak });
  const mark = (body, from = id) => tracker.osc(`7717;${from};${body}`, s.log.end);
  const print = (text) => { s.log.append(Buffer.from(text)); tracker.printed(s.log.end); };
  return Object.assign(s, {
    tracker, mark, print,
    wait: (ms) => { s.t += ms; },
    prompt: (status = 0, more = 0) => { mark(`P;${status};${more}`); print('$ '); },
    ready() { s.prompt(); s.wait(SETTLE_MS * 2); return s; },
    run: (text, status = 0, more = 0) => { mark('C'); print(text); s.prompt(status, more); },
    user: (what = ENTER) => tracker.userInput(what),
    // Types as an agent; returns the record. A character is printed first, so each input has its own position.
    agent: (text = 'x\r') => { print('.'); tracker.agentInput(s.log.end, text); return tracker.recordAt(s.log.end); },
    // [done, reason, [[exitCode, output], …]]
    status(record, opts) {
      const r = tracker.status(record, opts);
      return [r.done, r.untracked, r.commands.map((c) => [c.exitCode, s.log.read(c.from, c.to).text])];
    },
  });
}
const PENDING = [false, null, []];
const untracked = (why, commands = []) => [false, why, commands];

test('a command is the agent\'s with its exit code and output, once the prompt is back', () => {
  const s = setup().ready();
  const r = s.agent('make\r');
  assert.deepEqual(s.status(r), PENDING);
  s.mark('C');
  s.print('built\n');
  assert.deepEqual(s.status(r), PENDING);
  s.prompt(3);
  assert.deepEqual(s.status(r), [true, null, [[3, 'built\n']]]);
  s.user();
  s.run('users\n');
  assert.deepEqual(s.status(r), [true, null, [[3, 'built\n']]], 'later commands change nothing');
});

// Invariant: `pending` is true exactly while a result can still come, whatever the reason given for the moment.
test('pending tells the reasons that hold for the moment from the ones that stay', () => {
  const early = setup();
  const first = early.agent('x\r');
  early.wait(FIRST_PROMPT_MS);
  const pending = (s, r, opts) => { const { done, untracked, pending: p } = s.tracker.status(r, opts); return [done, untracked, p]; };
  assert.deepEqual(pending(early, first), [false, 'unsupported', true]);

  const s = setup().ready();
  const r = s.agent('x\r');
  assert.deepEqual(pending(s, r), [false, null, true]);
  s.wait(NOT_STARTED_MS);
  assert.deepEqual(pending(s, r), [false, 'not-started', true]);
  s.mark('C');
  assert.deepEqual(pending(s, r, { fullScreen: true }), [false, 'full-screen', true]);
  assert.deepEqual(pending(s, s.agent('y\r')), [false, 'program-running', false]);
  s.prompt();
  assert.deepEqual(pending(s, r), [true, null, false]);

  const none = setup({ reportsCommands: false });
  assert.deepEqual(pending(none, none.agent('x\r')), [false, 'unsupported', false]);
});

test('output ends at the end mark when the shell prints one', () => {
  const s = setup().ready();
  const r = s.agent();
  s.mark('C');
  s.print('out');
  s.mark('E');
  s.print('%   ');
  s.prompt();
  assert.deepEqual(s.status(r), [true, null, [[0, 'out']]]);
});

test('a line that ran nothing has no exit code, whatever status the shell keeps', () => {
  const s = setup().ready();
  const r = s.agent('fi\r');
  s.print('fi\nsyntax error\n');
  s.prompt(2);
  assert.deepEqual(s.status(r), [true, null, [[null, '$ .fi\nsyntax error\n']]]);
});

test('input in a new shell is tracked before its first prompt, which counts as no command', () => {
  const s = setup();
  const r = s.agent();
  s.prompt(0, 1);
  assert.deepEqual(s.status(r), PENDING);
  s.run('early\n');
  assert.deepEqual(s.status(r), [true, null, [[0, 'early\n']]]);
});

test('several lines give one command each, in order; the last one ends it', () => {
  const s = setup().ready();
  const r = s.agent('a\rb\rc\r');
  s.run('a\n', 0, 1);
  s.run('b\n', 1, 1);
  assert.deepEqual(s.status(r), [false, null, [[0, 'a\n'], [1, 'b\n']]]);
  s.wait(SPLIT_GRACE_MS);
  assert.equal(s.status(r)[0], false, 'input is still waiting');
  s.run('c\n', 2);
  assert.deepEqual(s.status(r), [true, null, [[0, 'a\n'], [1, 'b\n'], [2, 'c\n']]]);
});

test('lines that were one command, or that a program read, end it after the grace period', () => {
  const s = setup().ready();
  const r = s.agent('for i in 1\rdo echo $i\rdone\r');
  s.run('1\n');
  s.wait(SPLIT_GRACE_MS - 1);
  assert.deepEqual(s.status(r), [false, null, [[0, '1\n']]]);
  assert.equal(s.tracker.status(r).checkAt, s.t + 1);
  s.wait(1);
  assert.deepEqual(s.status(r), [true, null, [[0, '1\n']]]);
  // A mark inside the grace period goes on with the same input.
  s.wait(SETTLE_MS);
  const q = s.agent('a\rb\r');
  s.run('a\n');
  s.wait(SPLIT_GRACE_MS - 1);
  s.mark('C');
  s.wait(SPLIT_GRACE_MS);
  assert.equal(s.status(q)[0], false);
  s.print('b\n');
  s.prompt();
  assert.deepEqual(s.status(q), [true, null, [[0, 'a\n'], [0, 'b\n']]]);
});

// Invariant: the grace period also ends when nobody looks until the next mark comes, so a later command is not added.
test('a mark after the grace period finds the record closed', () => {
  for (const [what, next] of [['a command', (s) => s.run('users\n', 5)], ['a line that ran nothing', (s) => { s.print('\n'); s.prompt(5); }]]) {
    const s = setup().ready();
    const r = s.agent('a\rb\r');
    s.run('a\n');
    s.wait(SPLIT_GRACE_MS);
    next(s);
    assert.deepEqual(s.status(r), [true, null, [[0, 'a\n']]], what);
  }
});

// Invariant: an input with a finished command and lines left blocks later input by that alone: no input
// waits at the prompt, nobody else typed, and it was sent longer ago than SETTLE_MS.
test('an input with lines left keeps blocking after its first command, however long ago it was sent', () => {
  const s = setup().ready();
  const first = s.agent('a\rb\r');
  s.mark('C');
  s.wait(SETTLE_MS * 2);
  s.print('a\n');
  s.prompt(0, 0);
  s.wait(SPLIT_GRACE_MS - 1);
  assert.deepEqual(s.status(s.agent('c\r')), untracked('other-input'));
  assert.deepEqual(s.status(first), untracked('other-input', [[0, 'a\n']]));
});

// Invariant: such output starts at the prompt the line was typed at, not at an earlier prompt or command.
test('the output of a line that ran nothing starts at its own prompt', () => {
  const s = setup().ready();
  s.agent('a\r');
  s.run('one\n');
  s.agent('\r');
  s.print('\n');
  s.mark('P;0;0');
  s.print('here> ');
  const r = s.agent('fi\r');
  s.print('fi\nsyntax error\n');
  s.prompt(2);
  assert.deepEqual(s.status(r), [true, null, [[null, 'here> .fi\nsyntax error\n']]]);
});

// Invariant: each situation at the moment of typing gives its own reason, and nothing is tracked then.
test('why input cannot be tracked when it is typed', () => {
  const cases = [
    ['another login shell', 'unsupported', () => setup({ reportsCommands: false })],
    ['a shell that says it cannot report', 'unsupported', () => { const s = setup(); s.mark('U', '0'); return s; }],
    ['a program runs', 'program-running', () => { const s = setup().ready(); s.agent(); s.mark('C'); s.wait(60_000); return s; }],
    ['the user\'s program runs', 'program-running', () => { const s = setup().ready(); s.user(); s.mark('C'); s.wait(60_000); return s; }],
    ['the user submitted a line nothing answered, long ago', 'user-typed', () => { const s = setup().ready(); s.user(); s.wait(3_600_000); return s; }],
    ['the user typed before the first prompt', 'user-typed', () => { const s = setup(); s.user(KEY); s.wait(SETTLE_MS * 2); return s; }],
    ['an agent typed before the first prompt', 'other-input', () => { const s = setup(); s.agent(); s.wait(SETTLE_MS * 2); return s; }],
    ['input was waiting at the last prompt', 'other-input', () => { const s = setup().ready(); s.prompt(0, 1); s.wait(SETTLE_MS * 2); return s; }],
    ['the input before has commands and lines left', 'other-input', () => { const s = setup().ready(); s.agent('a\rb\r'); s.run('a\n'); return s; }],
    ['the input before was just sent', 'other-input', () => { const s = setup().ready(); s.agent(); s.wait(SETTLE_MS - 1); return s; }],
    ['the user pressed a key just now', 'user-typed', () => { const s = setup().ready(); s.user(KEY); s.wait(SETTLE_MS - 1); return s; }],
    ['the user pressed a key just before the prompt', 'user-typed', () => {
      const s = setup().ready(); s.user(); s.mark('C'); s.wait(10_000); s.user(KEY); s.wait(SETTLE_MS - 1); s.prompt(); s.wait(SETTLE_MS - 1); return s;
    }],
    ['no prompt shows yet after the user\'s input', 'user-typed', () => { const s = setup().ready(); s.user(); s.mark('C'); s.mark('P;0;0'); s.wait(60_000); return s; }],
    ['an agent pressed Ctrl+C just now', 'other-input', () => { const s = setup().ready(); s.agent(); s.run(''); s.tracker.agentInput(s.log.end, '\x03'); return s; }],
  ];
  for (const [what, why, given] of cases) {
    const s = given();
    const r = s.agent('mine\r');
    assert.deepEqual(s.status(r), untracked(why), what);
    s.mark('C');
    s.print('not mine\n');
    s.prompt();
    assert.deepEqual(s.status(r), untracked(why), `${what}: marks after it change nothing`);
  }
});

test('an agent is tracked again once the user\'s input has settled', () => {
  const tracked = (given) => { const s = setup().ready(); given(s); return s.tracker.status(s.agent()).untracked === null; };
  assert.ok(tracked((s) => { s.user(KEY); s.wait(SETTLE_MS); }), 'a key');
  assert.ok(tracked((s) => { s.user(); s.run('users\n'); s.wait(SETTLE_MS); }), 'a command');
  assert.ok(tracked((s) => { s.user(); s.print('\n'); s.prompt(); s.wait(SETTLE_MS); }), 'an empty line');
  assert.ok(tracked((s) => { s.user(); s.mark('C'); s.wait(SETTLE_MS); s.prompt(); }), 'a long command');
  assert.ok(tracked((s) => { s.user(); s.mark('C'); s.wait(9000); s.user(); s.print('\n'); s.prompt(); s.wait(SETTLE_MS); }), 'an answer to a program, such as a password');
  assert.ok(tracked((s) => { s.agent(); s.run('mine\n'); }), 'right after its own command');
});

test('a reason not tied to a user\'s line ends: the next mark frees a block the user left open', () => {
  const s = setup().ready();
  s.user();
  s.wait(60_000);
  assert.deepEqual(s.status(s.agent()), untracked('user-typed'));
  s.run('');
  s.wait(SETTLE_MS);
  assert.deepEqual(s.status(s.agent()), PENDING);
});

// Invariant: a user's line that reached the shell just after its prompt and is unfinished prints no mark, and still blocks.
test('a user\'s unfinished line that crossed a prompt on its way keeps agents untracked', () => {
  for (const [what, crossing] of [
    ['submitted while a program ran', (s) => { s.user(); s.mark('C'); s.wait(9000); s.user(); }],
    ['submitted right after another line', (s) => { s.user(); s.user(); s.mark('C'); }],
    ['submitted right after an agent\'s line', (s) => { s.agent(); s.user(); s.mark('C'); }],
  ]) {
    const s = setup().ready();
    crossing(s);
    s.prompt();
    s.print('echo "abc\n> ');
    s.wait(3_600_000);
    assert.deepEqual(s.status(s.agent('"\r')), untracked('user-typed'), what);
  }
});

// Invariant: the line break that shows such a line counts also after so much output that the log no longer holds it.
test('a user\'s unfinished line that crossed a prompt blocks also when its text has left the log', () => {
  const s = setup().ready();
  s.agent();
  s.mark('C');
  s.wait(600);
  s.user();
  s.prompt(3);
  const line = s.log.end;
  s.print('echo "abc\n> ');
  s.print('x'.repeat(LOG_MAX_CHARS));
  assert.equal(s.log.read(line).missed, true);
  assert.ok(!s.log.read(0).text.includes('\n'));
  s.wait(SETTLE_MS * 2);
  assert.deepEqual(s.status(s.agent('"\r')), untracked('user-typed'));
});

test('input that comes before the first mark ends the record; the user\'s command is never in it', () => {
  for (const [input, why] of [[(s) => s.user(), 'user-typed'], [(s) => s.user(KEY), 'user-typed'], [(s) => s.agent('other\r'), 'other-input']]) {
    const s = setup().ready();
    const r = s.agent();
    input(s);
    s.run('whose?\n');
    s.run('users\n');
    s.wait(60_000);
    assert.deepEqual(s.status(r), untracked(why));
  }
});

test('input while its command runs leaves that command the agent\'s, and nothing after it', () => {
  const s = setup().ready();
  const one = s.agent('sleep 1\r');
  s.mark('C');
  s.user();
  s.print('mine\n');
  s.prompt(0, 1);
  s.run('users\n');
  assert.deepEqual(s.status(one), [true, null, [[0, 'mine\n']]]);

  const t = setup().ready();
  const two = t.agent('a\rb\r');
  t.mark('C');
  t.user();
  t.print('mine\n');
  t.prompt(0, 1);
  t.run('whose?\n');
  assert.deepEqual(t.status(two), untracked('user-typed', [[0, 'mine\n']]));

  const u = setup().ready();
  const between = u.agent('a\rb\r');
  u.run('mine\n', 0, 1);
  u.user();
  u.run('whose?\n');
  assert.deepEqual(u.status(between), untracked('user-typed', [[0, 'mine\n']]), 'typed between its commands');
});

test('an agent\'s Ctrl+C does not end its own record', () => {
  const s = setup().ready();
  const r = s.agent('sleep 9\r');
  s.mark('C');
  s.tracker.agentInput(s.log.end, '\x03');
  s.print('^C');
  s.prompt(130);
  assert.deepEqual(s.status(r), [true, null, [[130, '^C']]]);
});

test('an input that was never answered gives way to the next one, which gets the result', () => {
  const s = setup().ready();
  const stuck = s.agent('echo "a\r');
  s.wait(SETTLE_MS);
  const next = s.agent('b"\r');
  s.run('a\nb\n');
  assert.deepEqual(s.status(stuck), untracked('other-input'));
  assert.deepEqual(s.status(next), [true, null, [[0, 'a\nb\n']]]);
});

test('reasons of the moment come from the clock or the screen, and a later answer still arrives', () => {
  const s = setup();
  const r = s.agent();
  assert.equal(s.tracker.status(r).checkAt, FIRST_PROMPT_MS);
  s.wait(FIRST_PROMPT_MS - 1);
  assert.deepEqual(s.status(r), PENDING);
  s.wait(1);
  assert.deepEqual(s.status(r), untracked('unsupported'));
  s.prompt(0, 1);
  assert.deepEqual(s.status(r), PENDING);
  assert.equal(s.tracker.status(r).checkAt, s.t + NOT_STARTED_MS);
  s.wait(NOT_STARTED_MS);
  assert.deepEqual(s.status(r), untracked('not-started'));
  s.mark('C');
  assert.deepEqual(s.status(r), PENDING);
  assert.deepEqual(s.status(r, { fullScreen: true }), untracked('full-screen'));
  assert.deepEqual(s.status(r), PENDING);
  s.prompt();
  assert.deepEqual(s.status(r, { fullScreen: true }), [true, null, [[0, '']]]);
});

test('a shell that turns out to report nothing ends what was typed into it', () => {
  const s = setup();
  const r = s.agent();
  s.mark('U', '0');
  assert.deepEqual(s.status(r), untracked('unsupported'));
});

test('marks of another id, and anything not exactly a mark, are ignored', () => {
  const s = setup().ready();
  const r = s.agent();
  for (const body of ['C', 'E', 'P;0;0']) s.mark(body, '43');
  s.mark('U', '0');
  for (const text of ['7717;42;C;', '7717;42;P;0', '7717;42;P;0;2', '7717;42;P;1000;0', ' 7717;42;C', '7717;42;c', '7717;x;C', '0;7717;42;C', '7717;42;C\n']) s.tracker.osc(text, s.log.end);
  s.wait(NOT_STARTED_MS);
  assert.deepEqual(s.status(r), untracked('not-started'), 'still at the prompt');
  s.run('mine\n');
  assert.deepEqual(s.status(r), [true, null, [[0, 'mine\n']]]);
});

test('a start mark counts only at the prompt', () => {
  const s = setup().ready();
  const r = s.agent('bash\r');
  s.mark('C');
  s.print('outer ');
  s.mark('C');
  s.print('inner');
  s.prompt();
  assert.deepEqual(s.status(r), [true, null, [[0, 'outer inner']]]);
});

// Invariant: of inputs at one position, a command never gives way to what it read, nor stands for what another program read.
test('input to a running command stands for that command only when both are at one position', () => {
  const s = setup().ready();
  const at = (text) => { s.tracker.agentInput(s.log.end, text); return s.tracker.latest(); };
  const command = at('x\r');
  s.mark('C');
  const answer = at('y\r');
  assert.notEqual(answer, command);
  assert.equal(s.tracker.recordAt(s.log.end), command, 'while it runs');
  s.mark('P;6;0');
  assert.equal(s.tracker.recordAt(s.log.end), command, 'once it has finished');
  assert.deepEqual(s.status(command), [true, null, [[6, '']]]);

  // The user's program, at the same position: the finished command is not its result.
  s.user();
  s.mark('C');
  const toUsers = at('z\r');
  assert.equal(s.tracker.recordAt(s.log.end), toUsers);
  assert.deepEqual(s.status(toUsers), untracked('program-running'));

  const moved = setup().ready();
  moved.agent();
  moved.mark('C');
  moved.print('? ');
  const later = moved.agent('y\r');
  assert.equal(later, moved.tracker.latest(), 'at a position of its own it counts itself');
});

test('fake marks add at most one command per line typed, and old inputs are forgotten', () => {
  const s = setup().ready();
  const r = s.agent('a\rb\r');
  for (let i = 0; i < 1000; i++) s.run('');
  assert.equal(s.tracker.status(r).commands.length, 2);
  const kept = Array.from({ length: RECORDS_MAX }, () => { s.agent(); return s.log.end; });
  assert.equal(s.tracker.recordAt(r.position), null);
  assert.ok(kept.every((p) => s.tracker.recordAt(p)));
});

test('an input without Enter is no record, and of two at one position the latest counts', () => {
  const s = setup().ready();
  s.tracker.agentInput(s.log.end, 'half');
  assert.equal(s.tracker.recordAt(s.log.end), null);
  s.tracker.agentInput(s.log.end, '\r');
  const first = s.tracker.recordAt(s.log.end);
  s.tracker.agentInput(s.log.end, 'b\n');
  assert.notEqual(s.tracker.recordAt(s.log.end), first);
  assert.deepEqual(s.status(s.tracker.recordAt(s.log.end)), untracked('other-input'));
});

// Invariant: a prompt with no input waiting ends the doubt about everything agents sent before it, whatever it was.
test('commands typed right after an agent quit a program are tracked', () => {
  for (const keys of [[':qa!\r'], ['\r'], ['\x1b[B\r'], ['\x18', 'y', '\r'], ['\x03'], ['a\rb\rc\r']]) {
    const s = setup().ready();
    s.agent('vim\r');
    s.mark('C');
    s.wait(60_000);
    for (const k of keys) s.tracker.agentInput(s.log.end, k);
    s.prompt();
    for (const status of [3, 4]) {
      const r = s.agent('make\r');
      s.run('out\n', status);
      assert.deepEqual(s.status(r), [true, null, [[status, 'out\n']]], JSON.stringify(keys));
    }
  }
});

// Invariant: input the prompt mark reports as waiting is not the next command, which is refused until a prompt has none.
test('while a line an agent typed ahead is waiting, the next command is not tracked', () => {
  const s = setup().ready();
  s.agent('sleep 9\r');
  s.mark('C');
  s.agent('(exit 5)\r');
  s.prompt(0, 1);
  const refused = s.agent('make\r');
  s.run('ahead\n', 5, 1);
  s.run('out\n', 3);
  assert.deepEqual(s.status(refused), untracked('other-input'));
  const r = s.agent('ls\r');
  s.run('out\n', 4);
  assert.deepEqual(s.status(r), [true, null, [[4, 'out\n']]]);
});

// Invariant: for input sent at a prompt the next prompt with nothing waiting ends the doubt, and without one SETTLE_MS does.
test('a Ctrl+C or a refused command at a prompt is in doubt until the next prompt', () => {
  for (const [what, send] of [['Ctrl+C', (s) => s.tracker.agentInput(s.log.end, '\x03')], ['a refused command', (s) => { s.agent('a\r'); assert.deepEqual(s.status(s.agent('b\r')), untracked('other-input')); }]]) {
    const s = setup().ready();
    send(s);
    s.print('\n');
    s.prompt();
    assert.deepEqual(s.status(s.agent('make\r')), PENDING, what);

    const none = setup().ready();
    send(none);
    none.wait(SETTLE_MS - 1);
    assert.deepEqual(none.status(none.agent('make\r')), untracked('other-input'), what);
    none.wait(SETTLE_MS);
    assert.deepEqual(none.status(none.agent('make\r')), PENDING, `${what}, with no prompt after it`);
  }
});

// Invariant: before the first prompt only an agent's first input is tracked, and only while nothing else was sent.
test('before the first prompt, a command after other input of an agent is not tracked', () => {
  const s = setup();
  const first = s.agent('a\r');
  assert.deepEqual(s.status(first), PENDING);
  const second = s.agent('b\r');
  const third = s.agent('c\r');
  for (const r of [first, second, third]) assert.deepEqual(s.status(r), untracked('other-input'));

  const t = setup();
  t.tracker.agentInput(t.log.end, '\x03');
  assert.deepEqual(t.status(t.agent('a\r')), untracked('other-input'));
});

// Invariant: agents' input neither hides nor ends the doubt about the user's.
test('a prompt that ends the doubt about an agent\'s input leaves that about the user\'s', () => {
  const s = setup().ready();
  s.agent('vim\r');
  s.mark('C');
  s.wait(60_000);
  s.user(KEY);
  s.agent(':qa!\r');
  s.prompt();
  s.wait(SETTLE_MS - 1);
  assert.deepEqual(s.status(s.agent('make\r')), untracked('user-typed'));

  const early = setup();
  early.user(KEY);
  early.agent('a\r');
  assert.deepEqual(early.status(early.agent('b\r')), untracked('user-typed'), 'before the first prompt');
});

// A pseudo-random sequence, the same on every run.
function random(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FLOOD = 'x'.repeat(LOG_MAX_CHARS + 1);

// One random session: the user and an agent type into a model shell that reads
// whole lines in order, with a delay each way. Returns every command the agent
// is given, as the true authors of its lines. With `floods`, commands leave
// background jobs that print more than the log keeps; `hidden` then counts the
// agent inputs typed into a line the user left open across a prompt, with the
// line's text gone from the log.
function play(seed, { floods = false } = {}) {
  const rnd = random(seed);
  const pick = (...xs) => xs[Math.floor(rnd() * xs.length)];
  // Both ways together stay below SETTLE_MS: that is what the constant promises.
  const lag = floods ? pick(150, 900) : pick(0, 1, 20, 150, 900);
  const s = setup();
  const events = [];
  let n = 0;
  const at = (t, run) => events.push({ t, n: n++, run });
  // Where a prompt was marked → who typed the lines it answers.
  const authors = new Map();

  // The shell: `idle` at a prompt, `open` inside a quote, `busy` running, `reading` in a program that reads one line.
  let mode = 'busy';
  let queue = [];
  let by = [];
  // Counts commands, so that the end of an interrupted one is not taken for a later one's.
  let nth = 0;
  const send = (run) => at(s.t + lag, run);
  let promptSeenAt = -Infinity;
  let userAt = -Infinity;
  let hidden = 0;
  function prompt() {
    const more = queue.length ? 1 : 0;
    const who = by;
    send(() => { authors.set(s.log.end, who); promptSeenAt = s.t; s.prompt(0, more); });
    mode = 'idle';
    by = [];
    pump();
  }
  function start({ kind, ms }) {
    const me = ++nth;
    send(() => { s.mark('C'); s.print('out\n'); });
    if (floods && kind === 'run') at(s.t + ms + pick(50, 1000), () => send(() => s.print(FLOOD)));
    mode = kind === 'read' ? 'reading' : 'busy';
    if (mode === 'busy') at(s.t + ms, () => { if (nth === me && mode === 'busy') prompt(); });
    else pump();
  }
  function pump() {
    while (queue.length && mode !== 'busy') {
      const line = queue.shift();
      if (mode === 'reading') return prompt();
      by.push(line.who);
      send(() => s.print(`${line.kind}\n`));
      const opens = mode === 'idle' && line.kind === 'quote';
      if (opens || (mode === 'open' && line.kind !== 'quote')) {
        mode = 'open';
        send(() => s.print('> '));
      } else if (mode === 'idle' && line.kind === 'empty') return prompt();
      else return start(line);
    }
  }
  function interrupt(who) {
    queue = [];
    // A command that runs stays its author's; at the prompt the Ctrl+C is what gets answered.
    if (mode === 'idle' || mode === 'open') by.push(who);
    nth++;
    prompt();
  }
  const line = (who) => ({ who, kind: floods ? pick('run', 'quote') : pick('run', 'run', 'run', 'quote', 'empty', 'read'), ms: pick(0, 5, 300, 4000) });

  const records = [];
  // An early Ctrl+C has shown the first prompt already.
  at(pick(0, 50, 3000), () => { if (nth === 0) prompt(); });
  let t = 0;
  for (let i = 0; i < 14; i++) {
    t += pick(0, 1, 30, 200, 1000, 2100, 2100, 6000);
    at(t, () => {
      const who = rnd() < 0.45 ? 'user' : 'agent';
      const lines = who === 'user' ? [line(who)] : Array.from({ length: pick(1, 1, 1, 2, 3) }, () => line(who));
      const ctrlC = who === 'user' && rnd() < 0.15;
      if (who === 'agent' && mode === 'open' && by.includes('user') && userAt < promptSeenAt && s.t - userAt >= SETTLE_MS && s.log.start > s.log.lastBreak) hidden++;
      if (who === 'user') {
        userAt = s.t;
        s.user();
      } else records.push(s.agent('x\r'.repeat(lines.length)));
      send(() => { if (ctrlC) interrupt(who); else { queue.push(...lines); pump(); } });
    });
  }
  while (events.length) {
    const e = events.reduce((a, b) => (b.t < a.t || (b.t === a.t && b.n < a.n) ? b : a));
    events.splice(events.indexOf(e), 1);
    s.t = e.t;
    e.run();
  }
  return { given: records.flatMap((r) => s.tracker.status(r).commands.map((c) => authors.get(c.to))), hidden };
}

// Invariant: whatever the order and the delays, no line of the user's is part of a command an agent is given.
test('against a model shell, the user\'s command is never given to an agent', () => {
  let given = 0;
  for (let seed = 1; seed <= 3000; seed++) {
    for (const who of play(seed).given) {
      assert.ok(who?.length && !who.includes('user'), `seed ${seed}: an agent got a command typed by ${who}`);
      given++;
    }
  }
  assert.ok(given > 1000, `only ${given} commands were given, so the test shows little`);
});

// Invariant: the same holds when the log has dropped the text around the prompt.
test('against a model shell with more output than the log keeps, the user\'s command is never given to an agent', () => {
  let hidden = 0;
  for (let seed = 1; seed <= 120; seed++) {
    const played = play(seed, { floods: true });
    for (const who of played.given) assert.ok(who?.length && !who.includes('user'), `seed ${seed}: an agent got a command typed by ${who}`);
    hidden += played.hidden;
  }
  assert.ok(hidden > 0, 'no agent typed into a hidden line, so the test shows nothing');
});
