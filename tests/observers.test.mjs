import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FIRST_PROMPT_MS } from '../lib/commandTracker.js';
import { BUSY_REPORT_MS } from '../lib/observers.js';
import { LOG_MAX_CHARS } from '../lib/outputLog.js';
import { QUIET_SETTLED_MS } from '../lib/shellType.js';
import { PROMPT, namedRanges, newOutput, readSeen, rig } from './observerRig.mjs';

const lines = (n) => Array.from({ length: n }, (_, i) => `line ${i}\n`).join('');
const paused = (r, s, id = 'obs') => [r.observers.paused(id, s.session.id), s.upstream.paused];

// Invariant: a finished command is told once, when the session is idle, with its exit code and everything printed since registering.
test('each finished command wakes the observer once, after its turn', async () => {
  const r = rig();
  const s = r.shell('s1', { name: 'dev server' });
  await s.print('before registering\n');
  const at = s.end;
  assert.deepEqual(r.observe(s), { position: at });
  await s.run('one\n');
  await s.run('two\n', 1);
  assert.deepEqual(r.messages(), [], 'held during the turn');
  await r.idle();
  const [text, ...more] = r.messages();
  assert.deepEqual(more, []);
  assert.ok(text.includes('Shell `s1` (dev server): 2 commands finished.'), text);
  assert.match(text, /Exit code 0, .*\nExit code 1, /);
  const output = newOutput(s, text);
  assert.ok(output.includes('one\n') && output.includes('two\n') && !output.includes('before registering'), output);
  await r.idle();
  assert.deepEqual(r.messages(), []);
});

test('a command running at registration is reported when it finishes, with the output since then', async () => {
  const r = rig();
  const s = r.shell();
  await s.print('\x1b]7717;42;C\x07early\n');
  r.observe(s);
  await r.idle();
  await s.print('late\n\x1b]7717;42;E\x07\x1b]7717;42;P;0;0\x07$ ');
  const [text] = r.messages();
  assert.match(newOutput(s, text), /late/);
  assert.doesNotMatch(newOutput(s, text), /early/);
});

// Invariant: new output is told after the silence, or once a minute from a program that never falls silent.
test('output wakes after quietMs of silence, and at the latest after BUSY_REPORT_MS', async () => {
  const r = rig();
  const s = r.shell('s1', { marks: false });
  r.observe(s, { wake: 'output', quietMs: 300 });
  await r.idle();
  await s.print('a\n');
  await r.advance(299);
  assert.deepEqual(r.messages(), []);
  await r.advance(1);
  assert.equal(r.messages().length, 1);

  await s.print('b\n');
  for (let t = 200; t < BUSY_REPORT_MS; t += 200) {
    await r.advance(200);
    await s.print('.');
  }
  assert.deepEqual(r.messages(), []);
  await r.advance(200);
  assert.equal(r.messages().length, 1);
});

// Invariant: after a command of its own, the shell's next prompt does not wake; what else came does.
test("after an own call that ended with a command, the prompt right after it does not wake", async () => {
  const r = rig();
  const s = r.shell();
  r.observe(s, { wake: 'output', quietMs: 100 });
  const from = s.end;
  await s.print('\x1b]7717;42;C\x07mine\n');
  const own = { kind: 'own', mode: undefined, from, position: s.end, reason: 'command', endedAt: r.clock.now() };
  await r.observers.delivered(readSeen(s, own), [[from, s.end]]);
  await r.advance(QUIET_SETTLED_MS - 1);
  await s.print(PROMPT);
  await r.idle();
  await r.advance(60_000);
  assert.deepEqual(r.messages(), []);
  // Later output does, and the prompt is in that message.
  await r.advance(QUIET_SETTLED_MS);
  await s.print('job done\n');
  await r.advance(100);
  const [text] = r.messages();
  assert.equal(newOutput(s, text), `${PROMPT}job done\n`);
});

test('output told before the own call still wakes after it', async () => {
  const r = rig();
  const s = r.shell();
  r.observe(s, { wake: 'output', quietMs: 100 });
  await s.print('the job said this\n');
  const from = s.end;
  await s.print('mine\n');
  await r.observers.delivered(readSeen(s, { kind: 'own', from, position: s.end, reason: 'command', endedAt: r.clock.now() }), [[from, s.end]]);
  await r.idle();
  await r.advance(100);
  const [text] = r.messages();
  assert.equal(newOutput(s, text), 'the job said this\n');
});

// Invariant: what the observer was returned never wakes it again, and what it did not consume stays held.
test('consume, peek, skip and the screen: what is told and what is consumed', async () => {
  const cases = [
    // [name, seen fields, shown ranges from (from, end), told everything, consumed up to]
    ['consume all', {}, (a, b) => [[a, b]], true, 'end'],
    ['consume a tail', {}, (a, b) => [[b - 4, b]], true, 'from'],
    ['consume a head', {}, (a) => [[a, a + 4]], true, 'from+4'],
    ['peek', { mode: 'peek' }, (a, b) => [[a, b]], true, 'from'],
    ['full screen uncut', { view: 'screen', fullScreen: true, from: null }, () => [], true, 'end'],
    ['full screen cut', { view: 'screen', fullScreen: true, from: null, screenCut: true }, () => [], false, 'from'],
    ['screen without a full-screen program', { view: 'screen', from: null }, () => [], false, 'from'],
    ['skip', { mode: 'skip', from: null }, () => [], true, 'end'],
    ['own output, shown in part', { kind: 'own', reason: 'quiet' }, (a, b) => [[b - 4, b]], true, 'from'],
    ['own screen', { kind: 'own', reason: 'quiet', view: 'screen', fullScreen: true, from: null }, () => [], true, 'end'],
  ];
  for (const [name, fields, shown, told, upTo] of cases) {
    const r = rig();
    const s = r.shell('s1', { marks: false });
    r.observe(s, { wake: 'output', quietMs: 100 });
    const from = s.end;
    await s.print(`${fields.fullScreen ? '\x1b[?1049h' : ''}0123456789\n`);
    await r.observers.delivered(readSeen(s, { from, position: s.end, ...fields }), shown(from, s.end));
    assert.equal(r.observers.held('obs', 's1').from, { end: s.end, from, 'from+4': from + 4 }[upTo], name);
    await r.idle();
    await r.advance(100);
    assert.equal(r.messages().length, told ? 0 : 1, name);
  }
});

// Invariant: a full-screen view covers only what was printed since the program went full-screen: what came before stays held and is reported.
test('a full-screen result does not cover what was printed before the switch', async () => {
  for (const fields of [{ view: 'screen' }, { kind: 'own', reason: 'quiet', view: 'screen' }]) {
    const r = rig();
    const s = r.shell('s1', { marks: false });
    r.observe(s, { wake: 'output', quietMs: 100 });
    await s.print('FATAL: disk\n\x1b[?1049heditor');
    await r.observers.delivered(readSeen(s, { ...fields, fullScreen: true, from: null, position: s.end }), []);
    assert.equal(r.observers.held('obs', 's1').from, 0, fields.kind);
    await r.idle();
    await r.advance(100);
    const [text] = r.messages();
    assert.equal(newOutput(s, text), 'FATAL: disk\n', fields.kind);
    assert.doesNotMatch(text, /full-screen program/);
  }
});

// Invariant: once the shell shows a prompt, output is ordinary output, also when a full-screen program died and left
// its screen showing: its positions are named, no screen stands for it, and a screen result covers none of it.
test('a full-screen program that died does not hide what follows it', async () => {
  for (const wake of ['commands', 'output']) {
    const r = rig({ maxChars: 100_000 });
    const s = r.shell();
    r.observe(s, { wake, quietMs: 100 });
    await s.run('\x1b[?1049hjunk', 137);
    await s.run(`ERROR 3 tests failed\n${'more\n'.repeat(100)}`, 1);
    const screen = s.session.screen();
    assert.equal(screen.fullScreen, false, wake);
    const from = r.observers.held('obs', 's1').from;
    await r.observers.delivered(readSeen(s, { view: 'screen', from: null, fullScreen: screen.fullScreen, position: s.end }), []);
    assert.equal(r.observers.held('obs', 's1').from, from, `${wake}: a screen consumed output`);
    await r.idle();
    await r.advance(100);
    const [text] = r.messages();
    assert.match(newOutput(s, text), /ERROR 3 tests failed/, wake);
    assert.doesNotMatch(text, /returns its screen/, wake);
    assert.match(text, /reads as fragments\./, wake);
    // The next full-screen program is one again.
    await s.print('\x1b[?1049heditor');
    assert.equal(s.session.screen().fullScreen, true, wake);
  }
});

// Invariant: a message about finished commands names all it marks as told, also with a full-screen program showing
// by the time it is built: what came after the command stays untold and is named later. A command that was itself
// full-screen ends where its screen did, and what it drew is named like any other output.
test('finished commands are told as such while a later full-screen program shows', async () => {
  for (const [name, output, fullScreen] of [['a plain command', 'one\n', false], ['a full-screen command', '\x1b[?1049hvim\x1b[?1049l', true]]) {
    const r = rig();
    const s = r.shell();
    const commands = [];
    s.session.onChange((what, c) => { if (what === 'finished') commands.push(c); });
    const from = s.end;
    r.observe(s);
    await s.run(output);
    await s.print('\x1b]7717;42;C\x07\x1b[?1049heditor');
    assert.equal(s.session.output.screenShows, true, name);
    const [{ to }] = commands;
    assert.equal(s.session.output.screenFrom(to) < to, fullScreen, `${name}: the command ends where its screen did`);
    await r.idle();
    const [first, ...more] = r.messages();
    assert.deepEqual(more, [], name);
    assert.match(first, /: 1 command finished\.\nExit code 0, [^\n]*\nAll new output: positions \d+ to \d+\./, name);
    assert.doesNotMatch(first, /full-screen program has new output/, name);
    assert.deepEqual(namedRanges('s1', first), [[from, to]], name);
    assert.equal(first.endsWith('reads as fragments.'), fullScreen, name);
    if (fullScreen) assert.match(newOutput(s, first), /vim/);

    await s.print(`\x1b[?1049l\x1b]7717;42;E\x07\x1b]7717;42;P;0;0\x07${PROMPT}`);
    const [second] = r.messages();
    const end = commands[1].to;
    assert.deepEqual(namedRanges('s1', second), [[to, end]], name);
    assert.match(newOutput(s, second), /editor/, name);

    await r.turn();
    for (const [a, b] of [first, second].flatMap((m) => namedRanges('s1', m))) {
      await r.observers.delivered(readSeen(s, { from: a, position: b }), [[a, b]]);
    }
    assert.equal(r.observers.held('obs', 's1').from, end, name);
  }
});

// Invariant: what an own call typed, and what it printed, wakes its caller no more, also before a full-screen switch;
// output from before the input is still reported, and nothing more is consumed than the screen holds.
test('an own call that opened a full-screen program leaves only what came before its input', async () => {
  for (const [name, earlier, more] of [['nothing earlier', '', {}], ['earlier output', 'before\n', {}], ['a cut screen', '', { screenCut: true }]]) {
    const r = rig();
    const s = r.shell('s1', { marks: false });
    r.observe(s, { wake: 'output', quietMs: 100 });
    await s.print(earlier);
    const typedAt = s.end;
    await s.print('vim notes\r\n\x1b[?1049heditor');
    await r.observers.delivered(readSeen(s, { kind: 'own', reason: 'quiet', view: 'screen', fullScreen: true, from: null, position: s.end, typedAt, ...more }), []);
    assert.equal(r.observers.held('obs', 's1').from, 0, name);
    await r.idle();
    await r.advance(100);
    const messages = r.messages();
    assert.equal(messages.length, earlier ? 1 : 0, name);
    if (earlier) {
      assert.equal(newOutput(s, messages[0]), earlier, name);
      assert.doesNotMatch(messages[0], /full-screen program/, name);
    }
  }
});

test('reading does nothing for a session that does not observe, and never touches another one', async () => {
  const r = rig();
  const s = r.shell('s1', { marks: false });
  r.observe(s);
  r.observe(s, { id: 'two' });
  await s.print('abc\n');
  await r.observers.delivered(readSeen(s, { from: 0, position: s.end }), [[0, s.end]]);
  await r.observers.delivered(readSeen(s, { id: 'nobody', from: 0, position: s.end }), [[0, s.end]]);
  assert.equal(r.observers.held('obs', 's1').from, s.end);
  assert.equal(r.observers.held('two', 's1').from, 0);
});

// Invariant: an exit code is told until a message or an own result gave it; reading only the output does not drop it.
test('a finished command stays due after read_shell, not after an own result or a skip', async () => {
  for (const [name, seen, told] of [
    ['read_shell', () => ({ kind: 'read' }), true],
    ['own result', (command) => ({ kind: 'own', reason: 'command', commands: [command] }), false],
    ['skip', () => ({ mode: 'skip' }), false],
  ]) {
    const r = rig();
    const s = r.shell();
    let command;
    s.session.onChange((what, c) => { if (what === 'finished') command = c; });
    r.observe(s);
    const from = s.end;
    await s.run('out\n');
    await r.observers.delivered(readSeen(s, { from, position: s.end, ...seen(command) }), [[from, s.end]]);
    await r.idle();
    const sent = r.messages();
    assert.equal(sent.length, told ? 1 : 0, name);
    if (told) assert.match(sent[0], /Exit code 0, [^\n]*\nNo new output\./);
  }
});

// Invariant: the terminal is held exactly while an observer has a full buffer, and released once it consumed all of it.
test('a full buffer holds the terminal until everything is consumed; consuming in part does not release it', async () => {
  const r = rig({ maxChars: 100 });
  const s = r.shell('s1', { marks: false });
  r.observe(s);
  await s.print('x'.repeat(99));
  assert.deepEqual(paused(r, s), [false, false]);
  await s.print('yz');
  assert.deepEqual(paused(r, s), [true, true]);
  await r.observers.delivered(readSeen(s, { from: 0, position: 50 }), [[0, 50]]);
  assert.deepEqual(paused(r, s), [true, true]);
  await r.observers.delivered(readSeen(s, { from: 50, position: s.end }), [[50, s.end]]);
  assert.deepEqual(paused(r, s), [false, false]);
});

test('each observer has its own buffer and the slowest holds the terminal', async () => {
  const r = rig({ maxChars: 100 });
  const s = r.shell('s1', { marks: false });
  r.observe(s);
  r.observe(s, { id: 'two' });
  await s.print(lines(20));
  await r.observers.delivered(readSeen(s, { from: 0, position: s.end }), [[0, s.end]]);
  assert.deepEqual(paused(r, s), [false, true]);
  assert.deepEqual(paused(r, s, 'two'), [true, true]);
  assert.equal(s.session.output.start, 0, "kept for the slower one");
  assert.deepEqual(s.session.info.observers, [{ id: 'obs', label: 'obs', paused: false }, { id: 'two', label: 'two', paused: true }]);
  r.observers.stopObserving('two', 's1');
  assert.deepEqual(paused(r, s), [false, false]);
});

test('one session observing two shells gets one message', async () => {
  const r = rig();
  const [a, b] = [r.shell('a'), r.shell('b')];
  r.observe(a);
  r.observe(b);
  await a.run('in a\n');
  await b.run('in b\n');
  await r.idle();
  const [text, ...more] = r.messages();
  assert.deepEqual(more, []);
  assert.ok(newOutput(a, text).includes('in a\n') && newOutput(b, text).includes('in b\n'), text);
});

test('registering again changes the choice, keeping what was told, and never doubles', async () => {
  const r = rig();
  const s = r.shell();
  const at = r.observe(s).position;
  await s.print('unreported\n');
  assert.deepEqual(r.observe(s, { wake: 'output', quietMs: 100 }), { position: at }, 'still unreported');
  assert.equal(s.session.info.observers.length, 1);
  await r.idle();
  await r.advance(100);
  assert.deepEqual(r.messages().map((t) => newOutput(s, t)), ['unreported\n']);
  await s.run('cmd\n');
  r.observe(s);
  await r.advance(60_000);
  assert.deepEqual(r.messages(), [], 'commands: those that finished before the change are not reported');
});

// Invariant: however observing ends, the hold goes and the page loses the observer; the observer is told unless it asked for it or is gone.
test('every ending releases the terminal and tells what it should', async () => {
  const endings = [
    ['own stop', (r, s) => r.observers.stopObserving('obs', s.session.id), null],
    ['user stop', (r, s) => assert.equal(r.observers.userStop(s.session.id, 'obs'), true), /the user stopped your observing\. Output after position \d+ was not reported\./],
    ['private', (_r, s) => s.session.setAccess('private'), /is private now, which ended your observing\./],
    ['exit', (_r, s) => s.exit(3), /has ended: exited \(code 3\)\. Your observing ended with it\./],
    ['closed pane', (_r, s) => s.kill(), /has ended: ended\..*It was closed: output you have not read is gone\./s],
    ['session ended', (r) => { r.rows = []; return r.hint(); }, null],
  ];
  for (const [name, cause, told] of endings) {
    const r = rig({ maxChars: 100 });
    const s = r.shell('s1', { marks: false });
    r.observe(s);
    await s.print(lines(1000));
    assert.equal(s.upstream.paused, true, name);
    await cause(r, s);
    await r.settle();
    assert.equal(s.upstream.paused, false, name);
    assert.deepEqual(s.session.info.observers, [], name);
    assert.equal(r.observers.observing('obs', 's1'), false, name);
    r.messages();
    r.sends.length = r.taken = 0;
    if (r.rows.length) await r.idle();
    const sent = r.messages();
    assert.equal(sent.length, told ? 1 : 0, `${name}: ${sent}`);
    if (told) assert.match(sent[0], told, name);
    assert.equal(r.link.opened, false, `${name}: the link closes with nothing left to tell`);
  }
});

test('lowering access to read changes nothing, and a user stop of a session that does not observe says so', async () => {
  const r = rig();
  const s = r.shell();
  r.observe(s);
  s.session.setAccess('read');
  assert.equal(r.observers.observing('obs', 's1'), true);
  assert.equal(r.observers.userStop('s1', 'two'), false);
  assert.equal(r.observers.userStop('nope', 'obs'), false);
});

// Invariant: an observer of commands is told when the shell turns out unable to report them.
test('a shell that turns out to report no commands ends observing them', async () => {
  for (const [name, cause] of [
    ['its mark', (_r, s) => s.print('\x1b]7717;42;U\x07text')],
    ['no first prompt', (r) => r.advance(FIRST_PROMPT_MS)],
  ]) {
    const r = rig();
    const s = r.shell('s1', { marks: false });
    r.observe(s);
    r.observe(s, { id: 'two', wake: 'output' });
    await cause(r, s);
    assert.equal(r.observers.observing('obs', 's1'), false, name);
    assert.equal(r.observers.observing('two', 's1'), true, name);
    await r.idle();
    assert.match(r.messages()[0], /cannot report finished commands, which ended your observing\. wake: "output" works in it\./, name);
  }
});

test('a first prompt in time keeps the observer of commands', async () => {
  const r = rig();
  const s = r.shell('s1', { marks: false });
  r.observe(s);
  await s.print('\x1b]7717;42;P;0;0\x07$ ');
  await r.advance(FIRST_PROMPT_MS);
  assert.equal(r.observers.observing('obs', 's1'), true);
});

// Invariant: observing raises what is kept, and ending it returns a running shell to the default at once; an ended one keeps all.
test('retention follows observing', async () => {
  for (const [name, cause, kept] of [
    ['stop', (r) => r.observers.stopObserving('obs', 's1'), LOG_MAX_CHARS],
    ['exit', (_r, s) => s.exit(0), 3 * LOG_MAX_CHARS],
  ]) {
    const r = rig({ maxChars: 4 * LOG_MAX_CHARS });
    const s = r.shell('s1', { marks: false });
    r.observe(s);
    await s.print('x'.repeat(3 * LOG_MAX_CHARS));
    assert.equal(s.session.output.start, 0, name);
    await cause(r, s);
    assert.equal(s.end - s.session.output.start, kept, name);
  }
});

test('the link to cc is open only while something is observed or to be told, and stop says nothing', async () => {
  const r = rig();
  assert.equal(r.link.opened, false);
  const s = r.shell();
  r.observe(s);
  assert.equal(r.link.opened, true);
  r.observers.stop();
  assert.equal(r.link.opened, false);
  await s.run('after\n');
  s.kill();
  await r.settle();
  assert.deepEqual(r.messages(), []);
});

test('a session that ended before registering is found at once', async () => {
  const r = rig();
  const s = r.shell();
  r.rows = [];
  r.observe(s);
  await r.settle();
  assert.equal(r.observers.observing('obs', 's1'), false);
});

// Invariant: an answer counts only while the turn that asked for it goes on; otherwise everything stays held.
test('an answer of a turn that is over counts nothing', async () => {
  for (const [name, row, asked, counts] of [
    ['the same turn', { status: 'turn', turnEndSeq: 3 }, 3, true],
    ['the session is idle', { status: 'idle', turnEndSeq: 3 }, 3, false],
    ['a later turn', { status: 'turn', turnEndSeq: 4 }, 3, false],
    ['an interrupt is on its way', { status: 'turn', turnEndSeq: 3, interrupting: true }, 3, false],
    ['the session is being rewritten', { status: 'exited', rewriteBlocksPrompts: true, turnEndSeq: 3 }, 3, false],
  ]) {
    const r = rig();
    const s = r.shell('s1', { marks: false });
    r.observe(s);
    await s.print('abc\n');
    Object.assign(r.rows[0], row);
    await r.observers.delivered(readSeen(s, { from: 0, position: s.end, turnEndSeq: asked }), [[0, s.end]]);
    assert.equal(r.observers.held('obs', 's1').from, counts ? s.end : 0, name);
  }
});

// Invariant: a skip drops the exit codes of what it skipped and no later ones; an own result drops those it returned and no others.
test('skip with until and an own result remove only their own exit codes', async () => {
  for (const [name, seen, left] of [
    ['skip up to the first command', (c) => ({ mode: 'skip', from: null, position: c[0].to }), ['3', '4']],
    ['own result of the second', (c) => ({ kind: 'own', reason: 'command', commands: [c[1]], from: c[1].from, position: c[1].to }), ['0', '4']],
  ]) {
    const r = rig();
    const s = r.shell();
    const commands = [];
    s.session.onChange((what, c) => { if (what === 'finished') commands.push(c); });
    r.observe(s);
    for (const status of [0, 3, 4]) await s.run(`status ${status}\n`, status);
    await r.observers.delivered(readSeen(s, seen(commands)), []);
    await r.idle();
    const [text] = r.messages();
    assert.deepEqual([...text.matchAll(/^Exit code (\d+),/gm)].map((m) => m[1]), left, name);
  }
});

test('a call hung up during the session listing consumes nothing', async () => {
  const r = rig();
  const s = r.shell('s1', { marks: false });
  r.observe(s);
  await s.print('abc\n');
  let release;
  const listing = r.listing;
  r.listing = () => new Promise((done) => { release = () => done(listing()); });
  const hangup = new AbortController();
  const counted = r.observers.delivered(readSeen(s, { from: 0, position: s.end }), [[0, s.end]], hangup.signal);
  hangup.abort();
  release();
  await counted;
  assert.equal(r.observers.held('obs', 's1').from, 0);
});

// Invariant: a session that is gone leaves no observation and no untold ending, and the link closes unless another observes.
test('nothing remains of a session that is gone', async () => {
  for (const another of [false, true]) {
    const r = rig();
    const a = r.shell('s1');
    const b = r.shell('s2');
    r.observe(a);
    r.observe(b);
    if (another) r.observe(a, { id: 'two' });
    r.observers.userStop('s1', 'obs');
    await r.settle();
    const [row] = r.rows.splice(0, 1);
    await r.hint();
    assert.equal(r.observers.observing('obs', 's2'), false);
    assert.equal(r.link.opened, another);
    // Listed idle again, it is told nothing: the ending went with it.
    r.rows.push({ ...row, status: 'idle' });
    await r.hint();
    assert.deepEqual(r.messages(), []);
  }
});

// Invariant: what is consumed, or held only for an observer that ended, is released once the buffer keeps more than its limit.
test('consumed output past the limit is released, also when the slowest observer ends', async () => {
  const r = rig({ maxChars: 100 });
  const s = r.shell('s1', { marks: false });
  r.observe(s);
  r.observe(s, { id: 'two' });
  await s.print('x'.repeat(1000));
  const read = (id, from, to) => r.observers.delivered(readSeen(s, { id, from, position: to }), [[from, to]]);
  await read('obs', 0, 1000);
  assert.equal(s.session.output.start, 0, 'held for the other one');
  await read('two', 0, 600);
  assert.equal(s.session.output.start, 600, 'no more output was needed to release it');
  r.observers.stopObserving('two', 's1');
  assert.equal(s.session.output.start, 900);
});

test('switching to output before the first prompt never ends it as unable to report commands', async () => {
  const r = rig();
  const s = r.shell('s1', { marks: false });
  r.observe(s);
  r.observe(s, { wake: 'output', quietMs: 100 });
  await r.advance(FIRST_PROMPT_MS);
  await s.print('\x1b]7717;42;U\x07text');
  assert.equal(r.observers.observing('obs', 's1'), true);
  await r.idle();
  await r.advance(100);
  assert.doesNotMatch(r.messages().join(), /cannot report finished commands/);
});

// Invariant: an exit code still untold when the shell ends is in the message that says it ended.
test('a command finished just before the shell exits keeps its exit code in the ending', async () => {
  const r = rig();
  const s = r.shell();
  r.observe(s);
  await s.run('built\n', 3);
  await s.exit(0);
  assert.deepEqual(r.messages(), [], 'held during the turn');
  await r.idle();
  const [text, ...more] = r.messages();
  assert.deepEqual(more, []);
  assert.match(text, /has ended: exited \(code 0\)[^]*\nExit code 3, /);
});

const MARKER = 'MARKER-7f3a';
const PRINTED = `\x1b]0;${MARKER}\x07${MARKER}\n`;

// Invariants: no message holds terminal output, the title included, and sending one consumes nothing.
test('a message holds no output and consumes none, whatever its news', async () => {
  const kinds = [
    // [name, wake, what happens, what the message says]
    ['commands', 'commands', (s) => s.run(PRINTED), /1 command finished\./],
    ['output', 'output', (s) => s.print(PRINTED), /: new output at positions /],
    ['full screen', 'output', (s) => s.print(`${PRINTED}\x1b[?1049h${PRINTED}`), /returns its screen while it shows\./],
    ['notice', 'output', (s) => s.print(PRINTED.repeat(100)), /is full/],
    ['exit', 'commands', async (s) => { await s.run(PRINTED, 2); await s.exit(1); }, /has ended: exited \(code 1\)/],
    ['closed', 'commands', async (s) => { await s.run(PRINTED, 2); s.kill(); }, /It was closed/],
    ['user stop', 'output', async (s, r) => { await s.print(PRINTED); r.observers.userStop('s1', 'obs'); }, /the user stopped/],
    ['private', 'output', async (s) => { await s.print(PRINTED); s.session.setAccess('private'); }, /is private now/],
    ['unsupported', 'commands', (s) => s.print(`${PRINTED}\x1b]7717;42;U\x07more`), /cannot report finished commands/],
  ];
  for (const [name, wake, happen, says] of kinds) {
    const r = rig({ maxChars: 500 });
    const s = r.shell('s1', { marks: name !== 'unsupported' });
    const from = s.end;
    r.observe(s, { wake, quietMs: 100 });
    // Everything happens during the turn, so it comes as one message; only the notice goes then.
    await happen(s, r);
    await r.advance(100);
    if (name !== 'notice') await r.idle();
    const [text, ...more] = r.messages();
    assert.deepEqual(more, [], name);
    assert.match(text ?? '', says, name);
    assert.doesNotMatch(text, new RegExp(MARKER), name);
    if (r.observers.observing('obs', 's1')) {
      assert.equal(r.observers.held('obs', 's1').from, from, name);
      assert.match(s.text(from), new RegExp(MARKER), name);
    }
  }
});

// Invariant: the named ranges are exactly the output not told before: nothing missing, nothing an own call returned or peeked.
test('a message names exactly what the observer was not told', async () => {
  const r = rig();
  const s = r.shell('s1', { marks: false });
  r.observe(s, { wake: 'output', quietMs: 100 });
  const own = async (text, fields, shown = true) => {
    const from = s.end;
    await s.print(text);
    await r.observers.delivered(readSeen(s, { from, position: s.end, ...fields }), shown ? [[from, s.end]] : []);
  };
  await s.print('first\n');
  await own('consumed\n');
  await s.print('second\n');
  await own('peeked\n', { mode: 'peek' });
  await s.print('third\n');
  await r.idle();
  await r.advance(100);
  const [text] = r.messages();
  assert.equal(newOutput(s, text), 'first\nsecond\nthird\n');
});

// Invariant: news is sent once, read or not; the next message names only what came after it.
test('news that is never read is not sent again', async () => {
  const r = rig();
  const s = r.shell('s1', { marks: false });
  r.observe(s, { wake: 'output', quietMs: 100 });
  await r.idle();
  await s.print('one\n');
  await r.advance(100);
  assert.deepEqual(r.messages().map((t) => newOutput(s, t)), ['one\n']);
  await r.hint();
  await r.turn();
  await r.idle();
  await r.advance(3 * BUSY_REPORT_MS);
  assert.deepEqual(r.messages(), []);
  await s.print('two\n');
  await r.advance(100);
  assert.deepEqual(r.messages().map((t) => newOutput(s, t)), ['two\n']);
  assert.equal(r.observers.held('obs', 's1').from, 0);
});

// Invariant: a full-screen program that shows is told as its screen, what came before it separately, and a seen screen not again.
test('a showing full-screen program leads to the screen hint', async () => {
  const r = rig();
  const s = r.shell('s1', { marks: false });
  r.observe(s, { wake: 'output', quietMs: 100 });
  await r.idle();
  const news = async () => {
    await r.advance(100);
    const [text = '', ...more] = r.messages();
    assert.deepEqual(more, []);
    return text.slice(text.indexOf('\n\n') + 2);
  };
  const hint = (from) => `Shell \`s1\`: a full-screen program has new output at positions ${from} to ${s.end}. That reads as fragments: read_shell without since returns its screen while it shows.`;

  await s.print('before\n\x1b[?1049heditor');
  assert.equal(await news(), `${hint(7)}\nNew output before it: positions 0 to 7.`);
  const told = s.end;
  await s.print(' more');
  assert.equal(await news(), hint(told), 'what was told is not named again');

  await s.print(' seen');
  await r.turn();
  await r.observers.delivered(readSeen(s, { view: 'screen', from: null, fullScreen: true, position: s.end }), []);
  await r.idle();
  assert.equal(await news(), '');
});

// Invariant: a closed shell's ending names no new output, which is gone, but keeps the exit codes; an open ended one's ranges read back.
test('an ending names positions only while they can be read', async () => {
  for (const closed of [false, true]) {
    const r = rig();
    const s = r.shell();
    r.observe(s);
    await s.run('built\n', 3);
    await s.print('left over\n');
    if (closed) s.kill();
    else await s.exit(0);
    await r.settle();
    await r.idle();
    const [text] = r.messages();
    assert.match(text, /\nExit code 3, output at positions \d+ to \d+\./);
    if (closed) {
      assert.match(text, /It was closed: output you have not read is gone\.$/);
      assert.doesNotMatch(text, /new output/i);
    } else assert.match(newOutput(s, text), /built\n[^]*left over\n$/);
  }
});

// Invariant: a message names all it marks as told, so reading what messages named leaves nothing held, also when
// the full-screen program it told of is gone or replaced by the first read.
test('the output of a showing full-screen program can be read by the named positions after it is gone', async () => {
  for (const [name, meanwhile] of [
    ['it quit', (s) => s.print('\x1b[?1049lafter\n')],
    // The next prompt of a command ends the screen it left.
    ['it crashed', (s) => s.print(`\x1b]7717;42;P;137;0\x07${PROMPT}`)],
    ['another started', (s) => s.print('\x1b[?1049l\x1b[?1049hsecond')],
  ]) {
    const r = rig();
    const s = r.shell();
    const from = s.end;
    r.observe(s, { wake: 'output', quietMs: 100 });
    await r.idle();
    const sent = async () => {
      await r.advance(100);
      const [text, ...more] = r.messages();
      assert.deepEqual(more, [], name);
      return text;
    };
    await s.print('before\n\x1b[?1049heditor');
    const first = await sent();
    assert.equal(newOutput(s, first), s.text(from), name);
    const told = s.end;
    await meanwhile(s);
    const second = await sent();
    assert.equal(newOutput(s, second), s.text(told), name);
    await r.turn();
    for (const [a, b] of [first, second].flatMap((m) => namedRanges('s1', m))) {
      await r.observers.delivered(readSeen(s, { from: a, position: b }), [[a, b]]);
    }
    assert.equal(r.observers.held('obs', 's1').from, s.end, name);
  }
});
