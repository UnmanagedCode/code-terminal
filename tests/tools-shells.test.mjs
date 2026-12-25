import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AGENT_SHELLS_PER_CHECKOUT } from '../lib/sessionManager.js';
import { RECENT_MAX_CHARS, VIEWS, VIEW_MAX_CHARS } from '../lib/toolViews.js';
import { attach, callTool, quietLog, toolHarness, until } from './helpers.mjs';

const withTools = (fn, opts) => async () => {
  const h = await toolHarness(opts);
  try { await fn(h); } finally { await h.close(); }
};
const page = async (h, s) => {
  const c = await attach(h.plugin.port, s.shell);
  await until(() => c.text.some((m) => m.type === 'hello'), 2000, 'hello');
  return c;
};
// Sends what the user types, and waits until the backend passed it on.
const userTypes = async (h, s, c, text) => {
  const before = h.typed(s.term).length;
  c.ws.send(Buffer.from(text), { binary: true });
  await until(() => h.typed(s.term).length >= before + text.length, 2000, 'the typed bytes');
};

test('type_shell sends text, then keys, with newline or CRLF as one Enter, and arrows in the program\'s mode', withTools(async (h) => {
  const s = await h.openAs('main');
  const r = await h.use('main', 'type_shell', { shell: s.shell, text: 'a\nb\té', keys: ['Up', 'Ctrl+c'], quietMs: 100 });
  assert.equal(r.since, 0);
  await until(() => h.typed(s.term) === 'a\rb\té\x1b[A\x03', 2000, 'the input');
  await h.print(s, 'x\x1b[?1h');
  assert.equal((await h.use('main', 'type_shell', { shell: s.shell, keys: ['Up'], quietMs: 100 })).since, 1);
  await until(() => h.typed(s.term).endsWith('\x03\x1bOA'), 2000, 'the application-mode arrow');
  await h.use('main', 'type_shell', { shell: s.shell, text: 'c\r\nd\x03', quietMs: 100 });
  await until(() => h.typed(s.term).endsWith('\x1bOAc\rd\x03'), 2000, 'the CRLF and the control character');
}));

test('bad arguments are refused with the rule, and what was typed is not repeated', withTools(async (h) => {
  const s = await h.openAs('main');
  const at = { shell: s.shell };
  for (const [tool, args] of [
    ['type_shell', at], ['type_shell', { ...at, keys: [] }], ['type_shell', { ...at, text: '', keys: [] }],
    ['type_shell', { ...at, keys: ['hunter2'] }], ['type_shell', { ...at, text: 'hunter2'.repeat(5000) }], ['type_shell', { ...at, text: 7 }], ['type_shell', { text: 'hunter2' }],
    ['type_shell', { ...at, txet: 'hunter2' }],
    ['read_shell', { ...at, lines: 5001 }], ['read_shell', { ...at, lines: -1 }], ['read_shell', { ...at, lines: 1, since: 0 }], ['read_shell', { ...at, since: 1 }], ['read_shell', { ...at, since: -1 }],
    ['wait_shell', { ...at, quietMs: 99 }], ['wait_shell', { ...at, quietMs: 60_001 }], ['wait_shell', { ...at, timeoutMs: 100_001 }], ['wait_shell', { ...at, text: [''] }],
    ['wait_shell', { ...at, text: 'x' }], ['wait_shell', { ...at, command: 'yes' }], ['wait_shell', { ...at, command: 1, since: 0 }], ['wait_shell', { ...at, since: 1 }],
    ['open_shell', {}], ['open_shell', { name: '' }], ['open_shell', { name: 'x'.repeat(41) }], ['open_shell', { name: 'a\nb' }],
  ]) {
    const r = await h.use('main', tool, args);
    assert.equal(r.code, 'INVALID_ARGUMENT', `${tool} ${JSON.stringify(args).slice(0, 80)}`);
    assert.doesNotMatch(r.error, /hunter2/);
  }
  assert.equal(h.typed(s.term), '');
  assert.equal((await h.rows()).length, 1);
}));

test('an empty array counts as omitted', withTools(async (h) => {
  const s = await h.openAs('main');
  assert.equal((await h.use('main', 'type_shell', { shell: s.shell, text: 'a', keys: [], quietMs: 100 })).since, 0);
  await until(() => h.typed(s.term) === 'a', 2000, 'the text');
  await h.print(s, 'READY');
  const none = await h.use('main', 'wait_shell', { shell: s.shell, text: [], since: 0, timeoutMs: 20 });
  assert.deepEqual([none.reason, none.match, none.alreadyOnScreen], ['timeout', null, false]);
  assert.equal((await h.use('main', 'wait_shell', { shell: s.shell, text: [], quietMs: 100, timeoutMs: 5000 })).reason, 'quiet');
}));

test('read_shell shows the screen and the scrollback asked for, or everything after a position', withTools(async (h) => {
  const s = await h.openAs('main');
  await h.print(s, Array.from({ length: 60 }, (_, i) => `line-${i}\r\n`).join(''));
  const screen = await h.use('main', 'read_shell', { shell: s.shell });
  assert.deepEqual([screen.view, screen.cursor, screen.fullScreen, screen.missed], ['screen', { row: 40, col: 1 }, false, false]);
  assert.equal(screen.text.split('\n')[0], 'line-21');
  assert.equal((await h.use('main', 'read_shell', { shell: s.shell, lines: 5 })).text.split('\n')[0], 'line-16');
  await h.print(s, '\x1b[?1049h\x1b[3;4Happ');
  const full = await h.use('main', 'read_shell', { shell: s.shell, lines: 100 });
  assert.deepEqual([full.fullScreen, full.text, full.cursor], [true, `\n\n   app${'\n'.repeat(37)}`, { row: 3, col: 7 }]);
  const since = await h.use('main', 'read_shell', { shell: s.shell, since: screen.position });
  assert.deepEqual([since.view, since.text, since.cursor, since.missed], ['output', 'app', null, false]);
}));

// Invariant: a screen comes while a full-screen program shows; what any other program draws comes as output, and read_shell gives its screen.
test('typing and waiting give the screen of a full-screen program, and the output of any other', withTools(async (h) => {
  const s = await h.openAs('main');
  const both = async (text) => {
    await h.use('main', 'type_shell', { shell: s.shell, text: 'x', quietMs: 100 });
    const { position } = (await h.use('main', 'list_shells')).shells[0];
    await h.print(s, text);
    const waited = await h.use('main', 'wait_shell', { shell: s.shell, since: position, quietMs: 100 });
    const call = h.use('main', 'type_shell', { shell: s.shell, text: 'y', quietMs: 300 });
    await until(() => h.typed(s.term).endsWith('y'), 2000, 'the input');
    await h.print(s, text);
    const typed = await call;
    for (const r of [waited, typed]) {
      const output = r.view === 'output';
      assert.deepEqual([r.from === null, r.cursor === null, r.rows, r.scrollback], [!output, output, output ? null : 40, output ? null : 0]);
    }
    assert.equal(waited.view, typed.view);
    return typed;
  };
  const plain = await both('a\rb\x1b[Kc\r\n');
  assert.deepEqual([plain.view, plain.text], ['output', 'a\nbc\n']);
  assert.equal(plain.from + plain.text.length, plain.position);
  const drawn = await both('\x1b[H\x1b[Jtop');
  assert.deepEqual([drawn.view, drawn.text.trim()], ['output', 'top']);
  assert.equal((await h.use('main', 'read_shell', { shell: s.shell })).text.split('\n')[0], 'top');
  const full = await both('\x1b[?1049hvim');
  assert.deepEqual([full.view, full.fullScreen], ['screen', true]);
  assert.equal((await h.use('main', 'wait_shell', { shell: s.shell, quietMs: 100 })).view, 'screen', 'also when nothing new was printed');
  const quit = await both('\x1b[40;1H\x1b[?1049l$ ');
  assert.deepEqual([quit.view, quit.fullScreen], ['output', false], 'a program that just quit');
}));

test('each line of a screen\'s text is one row, so the cursor\'s is found, and only trailing spaces are dropped', withTools(async (h) => {
  const s = await h.openAs('main');
  await h.print(s, `${Array.from({ length: 60 }, (_, i) => `line-${i}\r\n`).join('')}\x1b[2J\x1b[5;1H  two  words   \x1b[6;1Hnbsp\u00a0\u00a0\x1b[7;1H   \x1b[5;4H`);
  for (const lines of [undefined, 0, 7, 5000]) {
    const r = await h.use('main', 'read_shell', { shell: s.shell, lines });
    const rows = r.text.split('\n');
    assert.equal(rows.length, r.scrollback + r.rows);
    assert.equal(rows[r.scrollback + r.cursor.row - 1], '  two  words');
    assert.equal(rows[r.scrollback + 5], 'nbsp\u00a0\u00a0');
    assert.ok(!rows.some((row) => row.endsWith(' ')));
    if (lines === 7) assert.equal(r.scrollback, 7);
  }
}));

test('an unfinished user line blocks agents\' typing, before the send and for good, and Enter frees it', withTools(async (h) => {
  const s = await h.openAs('main');
  const c = await page(h, s);
  await userTypes(h, s, c, 'half');
  assert.equal((await h.use('main', 'list_shells')).shells[0].userLine, true);
  const r = await h.use('main', 'type_shell', { shell: s.shell, text: 'AGENT\n' });
  assert.equal(r.code, 'USER_TYPING');
  assert.equal(r.details.shell, s.shell);
  assert.ok(r.error.includes(r.details.link), 'the message names the shell the user has to go to');
  c.ws.close();
  await until(() => c.closed !== null, 2000, 'the page to leave');
  assert.equal((await h.use('main', 'type_shell', { shell: s.shell, text: 'AGENT\n' })).code, 'USER_TYPING', 'an abandoned line still blocks');
  const again = await page(h, s);
  await userTypes(h, s, again, '\r');
  assert.equal(h.typed(s.term), 'half\r', 'a refused call sent something');
  assert.equal((await h.use('main', 'type_shell', { shell: s.shell, text: 'ok', quietMs: 100 })).code, undefined);
  await until(() => h.typed(s.term) === 'half\rok', 2000, 'the agent\'s text');
}));

test('leaving a full-screen program with one key lets agents type again', withTools(async (h) => {
  const s = await h.openAs('main');
  const c = await page(h, s);
  await h.print(s, 'x\x1b[?1049h');
  await userTypes(h, s, c, 'q');
  assert.equal((await h.use('main', 'type_shell', { shell: s.shell, text: 'a' })).code, 'USER_TYPING');
  await h.print(s, '\x1b[?1049l$');
  assert.equal((await h.use('main', 'type_shell', { shell: s.shell, text: 'a', quietMs: 100 })).code, undefined);
}));

test('reading, typing and waiting leave the browser attached', withTools(async (h) => {
  const s = await h.openAs('main');
  const c = await page(h, s);
  await h.use('main', 'read_shell', { shell: s.shell });
  await h.use('main', 'type_shell', { shell: s.shell, text: 'a', quietMs: 100 });
  await h.use('main', 'wait_shell', { shell: s.shell, timeoutMs: 1 });
  await h.print(s, 'still here');
  await until(() => c.output().includes('still here'), 2000, 'live output');
  assert.equal(c.closed, null);
  assert.ok(!c.text.some((m) => m.type === 'detached'));
}));

test('bytes the user types appear in no result, refusal or log', async () => {
  const logged = [];
  const log = Object.fromEntries(['log', 'warn', 'error'].map((k) => [k, (...a) => logged.push(a.join(' '))]));
  await withTools(async (h) => {
    const s = await h.openAs('main');
    const c = await page(h, s);
    await userTypes(h, s, c, 'hunter2');
    const seen = [];
    for (const format of ['json', 'text']) {
      for (const [tool, args] of [['list_shells', {}], ['read_shell', { shell: s.shell }], ['read_shell', { shell: s.shell, since: 0 }], ['type_shell', { shell: s.shell, text: 'a' }], ['type_shell', { shell: s.shell, steps: [{ text: 'a' }] }], ['wait_shell', { shell: s.shell, timeoutMs: 1 }]]) {
        seen.push(JSON.stringify(await callTool(h.plugin.port, 'main', tool, args, { format })));
      }
    }
    // Typed while a call is between its steps.
    await userTypes(h, s, c, '\r');
    for (const format of ['json', 'text']) {
      const call = callTool(h.plugin.port, 'main', 'type_shell', { shell: s.shell, steps: [{ text: 'a', quietMs: 5000 }, { text: 'b' }] }, { format });
      const before = h.typed(s.term).length;
      await until(() => h.typed(s.term).length > before, 2000, 'the first step');
      await userTypes(h, s, c, 'hunter2\r');
      seen.push(JSON.stringify(await call));
      assert.match(seen.at(-1), /user-typed|the user typed/);
    }
    assert.doesNotMatch(seen.join('\n'), /hunter2/);
  }, { log })();
  assert.doesNotMatch(logged.join('\n'), /hunter2/);
});

const BASH = { argv: ['/bin/bash'] };
const MARK = (body) => `\x1b]7717;42;${body}\x07`;
const PROMPT = (status = 0, more = 0) => `${MARK(`P;${status};${more}`)}$ `;

test('command needs since to be where an input that pressed Enter was typed', withTools(async (h) => {
  const s = await h.openAs('main');
  const wait = (args) => h.use('main', 'wait_shell', { shell: s.shell, command: true, timeoutMs: 20, ...args });
  await h.print(s, PROMPT());
  assert.equal((await wait({ since: 0 })).code, 'INVALID_ARGUMENT', 'nothing was typed');
  const { since: position } = await h.use('main', 'type_shell', { shell: s.shell, text: 'ls', quietMs: 100 });
  const refused = [await wait({ since: position }), await wait({ since: position - 1 }), await wait({})];
  for (const r of refused) assert.deepEqual([r.code, r.error], ['INVALID_ARGUMENT', 'command needs since: the since type_shell returned for the input that pressed Enter']);
  assert.equal((await wait({ command: false })).reason, 'timeout', 'false is the same as omitted');
  await h.use('main', 'type_shell', { shell: s.shell, keys: ['Enter'], quietMs: 100 });
  assert.equal((await wait({ since: position })).reason, 'timeout', 'the two inputs share a position; the one with Enter counts');
}, BASH));

test('a command that is not a boolean is refused by that rule, also with a valid since', withTools(async (h) => {
  const s = await h.openAs('main');
  await h.print(s, PROMPT());
  const { since: position } = await h.use('main', 'type_shell', { shell: s.shell, text: 'ls\n', quietMs: 100 });
  const wait = (command) => h.use('main', 'wait_shell', { shell: s.shell, since: position, command, timeoutMs: 20 });
  assert.equal((await wait(true)).reason, 'timeout', 'since names an input');
  for (const command of ['true', 1, 0, '', null, [], {}]) {
    const r = await wait(command);
    assert.deepEqual([r.code, r.error], ['INVALID_ARGUMENT', 'command must be true or false'], JSON.stringify(command));
  }
}, BASH));

test('command gives each command\'s exit code and output, and text and timeout the ones finished so far', withTools(async (h) => {
  const s = await h.openAs('main');
  await h.print(s, PROMPT());
  const { since: position } = await h.use('main', 'type_shell', { shell: s.shell, text: 'a\nb\n', quietMs: 100 });
  const wait = (args) => h.use('main', 'wait_shell', { shell: s.shell, since: position, command: true, timeoutMs: 2000, ...args });
  await h.print(s, `a\r\n${MARK('C')}one\r\n${PROMPT(0, 1)}b\r\n${MARK('C')}two`);
  const one = { exitCode: 0, output: 'one\n' };
  for (const [reason, args] of [['timeout', { timeoutMs: 20 }], ['text', { text: ['two'] }], ['quiet', { quietMs: 100 }]]) {
    const r = await wait(args);
    assert.deepEqual([r.reason, r.commands, r.untracked], [reason, [one], null]);
  }
  assert.deepEqual((await wait({ command: undefined, text: ['two'] })).commands, [], 'not asked for');
  await h.print(s, PROMPT(4));
  const r = await wait();
  assert.deepEqual([r.reason, r.commands, r.untracked], ['command', [one, { exitCode: 4, output: 'two' }], null]);
}, BASH));

const WAITED = { shell: 's', state: { kind: 'running' }, match: null, alreadyOnScreen: false, position: 9, missed: false, view: 'output', from: 2, cursor: null, rows: null, scrollback: null, fullScreen: false };

test('as text, an untracked wait shows the commands finished so far and the whole output', () => {
  const text = VIEWS.wait_shell({
    ...WAITED, reason: 'untracked', untracked: 'user-typed',
    commands: [{ exitCode: 3, output: 'first-command' }, { exitCode: 0, output: 'second-command' }], text: 'everything-printed',
  });
  assert.match(text, /The user typed[\s\S]*Exit code 3\.\n---\nfirst-command\nExit code 0\.\n---\nsecond-command\n---\neverything-printed$/);
});

// Invariant: the limit holds for all outputs together, a short one is shown whole, and every cut one says so and keeps its end.
test('as text, several long outputs share one limit', () => {
  const long = (c) => c.repeat(RECENT_MAX_CHARS) + c.toUpperCase();
  for (const [reason, untracked, output] of [['command', null, 'unused'], ['untracked', 'user-typed', long('z')]]) {
    const outputs = ['q', 'j', 'w'].map(long);
    const text = VIEWS.wait_shell({ ...WAITED, reason, untracked, commands: [...outputs, '#short#'].map((o) => ({ exitCode: 0, output: o })), text: output });
    const cut = untracked ? 4 : 3;
    // Only the long outputs hold runs of one letter.
    const shown = [...text.matchAll(/(?:([qjwz])\1{50,})[QJWZ]/g)].map((m) => m[0]);
    assert.equal(shown.length, cut, reason);
    assert.ok(shown.join('').length + '#short#'.length <= RECENT_MAX_CHARS, `${reason}: ${shown.join('').length} characters`);
    assert.ok(text.includes('#short#'));
    assert.equal(text.match(/earlier characters left out/g).length, cut);
  }
});

// Invariant: the text view says so whenever `missed` is set, also when only a command's output was cut.
test('as text, a cut command output is reported as discarded', () => {
  const r = {
    ...WAITED, reason: 'command', untracked: null, commands: [{ exitCode: null, output: 'cut' }], text: '$ ',
  };
  assert.match(VIEWS.wait_shell({ ...r, missed: true }), /already discarded/);
  assert.doesNotMatch(VIEWS.wait_shell({ ...r, missed: false }), /already discarded/);
});

test('another login shell answers unsupported at once', withTools(async (h) => {
  const s = await h.openAs('main');
  const { since: position } = await h.use('main', 'type_shell', { shell: s.shell, text: 'ls\n', quietMs: 100 });
  const r = await h.use('main', 'wait_shell', { shell: s.shell, since: position, command: true, timeoutMs: 100_000 });
  assert.deepEqual([r.reason, r.untracked, r.commands], ['untracked', 'unsupported', []]);
}));

test('as text, a command wait shows exit codes and outputs, and an untracked one why and the output', withTools(async (h) => {
  const s = await h.openAs('main');
  await h.print(s, PROMPT());
  const type = async (text) => (await h.use('main', 'type_shell', { shell: s.shell, text, quietMs: 100 })).since;
  const asText = async (since) => (await callTool(h.plugin.port, 'main', 'wait_shell', { shell: s.shell, since, command: true, timeoutMs: 5000 }, { format: 'text' })).text;
  const long = `START${'x'.repeat(VIEW_MAX_CHARS)}`;
  const first = await type('a\nb\nc\n');
  await h.print(s, `TYPED\r\n${MARK('C')}${long}${PROMPT(7, 1)}`);
  await h.print(s, `${MARK('C')}short${PROMPT(0, 1)}`);
  await h.print(s, `${PROMPT()}`);
  const text = await asText(first);
  assert.match(text, /Exit code 7\.[\s\S]*Exit code 0\.\n---\nshort\nNothing ran\./);
  assert.doesNotMatch(text, /START|TYPED/);
  assert.ok(text.length < RECENT_MAX_CHARS + 1000, `${text.length} characters`);
  await h.print(s, `${MARK('C')}prog`);
  const second = await type('x\n');
  await h.print(s, 'answer');
  assert.match(await asText(second), /running program[\s\S]*answer/);
}, BASH));

test('an ended shell takes no input but can still be read and closed', withTools(async (h) => {
  const s = await h.openAs('main');
  await h.print(s, 'last words');
  s.term.ws.send(JSON.stringify({ type: 'exit', code: 3, signal: null }));
  await until(async () => (await h.rows())[0].state.kind === 'exited', 2000, 'the exit');
  assert.equal((await h.use('main', 'type_shell', { shell: s.shell, text: 'a' })).code, 'SHELL_NOT_RUNNING');
  const r = await h.use('main', 'read_shell', { shell: s.shell });
  assert.deepEqual([r.text.trimEnd(), r.state], ['last words', { kind: 'exited', code: 3, signal: null, error: null }]);
  assert.equal((await h.use('main', 'close_shell', { shell: s.shell })).closed, true);
}));

test('close_shell ends an agent\'s shell and refuses one the user opened', withTools(async (h) => {
  const mine = await h.openAs('main');
  const users = await h.openAsUser('alpha', null, 'type');
  const refused = await h.use('main', 'close_shell', { shell: users.shell });
  assert.equal(refused.code, 'SHELL_USER_OPENED');
  assert.ok(refused.error.includes(refused.details.link), 'the message names the shell the user has to close');
  assert.equal((await h.use('main', 'close_shell', { shell: mine.shell })).closed, true);
  await until(() => mine.term.closed !== null, 2000, 'the upstream to close');
  assert.equal(users.term.closed, null);
  assert.deepEqual((await h.rows()).map((r) => r.id), [users.shell]);
}));

test('opens in parallel cannot pass the limit; ended shells count, the user\'s and other checkouts\' do not', withTools(async (h) => {
  await h.openAsUser();
  const results = await Promise.all(Array.from({ length: AGENT_SHELLS_PER_CHECKOUT + 4 }, () => h.use('main', 'open_shell', { name: 'x' })));
  assert.equal(results.filter((r) => r.shell).length, AGENT_SHELLS_PER_CHECKOUT);
  assert.deepEqual([...new Set(results.filter((r) => !r.shell).map((r) => r.code))], ['SHELL_LIMIT']);
  assert.ok((await h.use('feat', 'open_shell', { name: 'x' })).shell);
  h.fake.terminals[1].ws.send(JSON.stringify({ type: 'exit', code: 0 }));
  await until(async () => (await h.rows()).some((r) => r.state.kind === 'exited'), 2000, 'an exit');
  assert.equal((await h.use('main', 'open_shell', { name: 'x' })).code, 'SHELL_LIMIT');
  await h.use('main', 'close_shell', { shell: results.find((r) => r.shell).shell });
  assert.ok((await h.use('main', 'open_shell', { name: 'x' })).shell);
}));

test('a refused open keeps cc\'s code and text, and gives its place back', withTools(async (h) => {
  h.fake.terminal = () => ({ refuse: { status: 501, body: { error: 'no pty here', code: 'SYSTEM_NO_PTY' } } });
  for (let i = 0; i <= AGENT_SHELLS_PER_CHECKOUT; i++) {
    const r = await h.use('main', 'open_shell', { name: 'x' });
    assert.deepEqual([r.code, r.error], ['SYSTEM_NO_PTY', 'no pty here']);
  }
  h.fake.terminal = () => undefined;
  assert.ok((await h.use('main', 'open_shell', { name: 'x' })).shell);
}));

test('a shell outlives the session that opened it', withTools(async (h) => {
  const s = await h.openAs('main');
  h.fake.instances.splice(h.fake.instances.findIndex((r) => r.sessionId === 'main'), 1);
  assert.equal((await h.use('main', 'list_shells')).code, 'CALLER_UNKNOWN');
  assert.deepEqual((await h.use('planner', 'list_shells')).shells.map((r) => [r.shell, r.state.kind]), [[s.shell, 'running']]);
}));

test('a shell whose open cc gave up on is closed, since nobody learned its id', withTools(async (h) => {
  const hangup = new AbortController();
  h.fake.terminal = async () => {
    hangup.abort();
    await new Promise((r) => setTimeout(r, 50));
  };
  await assert.rejects(callTool(h.plugin.port, 'main', 'open_shell', { name: 'x' }, { signal: hangup.signal }));
  await until(() => h.fake.terminals.length === 1 && h.fake.terminals[0].closed !== null, 2000, 'the orphan to close');
  assert.deepEqual(await h.rows(), []);
}));

test('the text view keeps the end of long output and says what it left out; JSON is complete', withTools(async (h) => {
  const s = await h.openAs('main');
  const long = `START${'x'.repeat(VIEW_MAX_CHARS)}END`;
  await h.print(s, long);
  const args = { shell: s.shell, since: 0 };
  await until(async () => (await h.use('main', 'read_shell', args)).text === long, 2000, 'the whole output');
  const { text } = await callTool(h.plugin.port, 'main', 'read_shell', args, { format: 'text' });
  assert.ok(text.endsWith('xEND'));
  assert.doesNotMatch(text, /START/);
  assert.match(text, /\b8 earlier characters/);
}));

test('as text, open_shell tells the new shell\'s id and link, and close_shell which one it closed', withTools(async (h) => {
  const asText = async (tool, args) => (await callTool(h.plugin.port, 'feat', tool, args, { format: 'text' })).text;
  const opened = await asText('open_shell', { name: 'dev server' });
  const [row] = (await h.use('feat', 'list_shells')).shells;
  for (const part of [row.shell, row.link, 'dev server', 'alpha/feat', 'running']) assert.ok(opened.includes(part), `${part} in: ${opened}`);
  const closed = await asText('close_shell', { shell: row.shell });
  assert.ok(closed.includes(row.shell), closed);
  assert.deepEqual((await h.use('feat', 'list_shells')).shells, []);
}));

test('an unexpected fault is INTERNAL, without its text', async () => {
  const errors = [];
  await withTools(async (h) => {
    h.fake.instances[0].project = 'alpha';
    h.fake.worktrees.alpha = { status: 200, body: { not: 'a list' } };
    const r = await h.use('feat', 'open_shell', { name: 'x' });
    assert.equal(r.code, 'INTERNAL');
    assert.equal(errors.length, 1);
  }, { log: { ...quietLog, error: (e) => errors.push(e) } })();
});
