import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AGENT_SHELLS_PER_CHECKOUT } from '../lib/sessionManager.js';
import { VIEW_MAX_CHARS } from '../lib/toolViews.js';
import { attach, callTool, quietLog, toolHarness, until } from './helpers.mjs';

const withTools = (fn, opts) => async () => {
  const h = await toolHarness(opts);
  try { await fn(h); } finally { await h.close(); }
};
const page = async (h, s) => {
  const c = await attach(h.plugin.port, s.shell, { query: '&replies=backend' });
  await until(() => c.text.some((m) => m.type === 'hello'), 2000, 'hello');
  return c;
};
// Sends what the user types, and waits until the backend passed it on.
const userTypes = async (h, s, c, text) => {
  const before = h.typed(s.term).length;
  c.ws.send(Buffer.from(text), { binary: true });
  await until(() => h.typed(s.term).length >= before + text.length, 2000, 'the typed bytes');
};

test('type_shell sends text, then keys, with newline as Enter and arrows in the program\'s mode', withTools(async (h) => {
  const s = await h.openAs('main');
  const r = await h.use('main', 'type_shell', { shell: s.shell, text: 'a\nb\té', keys: ['Up', 'Ctrl+c'] });
  assert.equal(r.position, 0);
  await until(() => h.typed(s.term) === 'a\rb\té\x1b[A\x03', 2000, 'the input');
  await h.print(s, 'x\x1b[?1h');
  assert.equal((await h.use('main', 'type_shell', { shell: s.shell, keys: ['Up'] })).position, 1);
  await until(() => h.typed(s.term).endsWith('\x03\x1bOA'), 2000, 'the application-mode arrow');
}));

test('bad arguments are refused with the rule, and what was typed is not repeated', withTools(async (h) => {
  const s = await h.openAs('main');
  const at = { shell: s.shell };
  for (const [tool, args] of [
    ['type_shell', at], ['type_shell', { ...at, keys: [] }], ['type_shell', { ...at, text: '', keys: [] }], ['type_shell', { ...at, text: 'hunter2\x03' }], ['type_shell', { ...at, text: 'hunter2\r' }], ['type_shell', { ...at, text: 'hunter2\x85' }],
    ['type_shell', { ...at, keys: ['hunter2'] }], ['type_shell', { ...at, text: 'hunter2'.repeat(5000) }], ['type_shell', { ...at, text: 7 }], ['type_shell', { text: 'hunter2' }],
    ['type_shell', { ...at, txet: 'hunter2' }],
    ['read_shell', { ...at, lines: 5001 }], ['read_shell', { ...at, lines: -1 }], ['read_shell', { ...at, lines: 1, since: 0 }], ['read_shell', { ...at, since: 1 }], ['read_shell', { ...at, since: -1 }],
    ['wait_shell', { ...at, quietMs: 99 }], ['wait_shell', { ...at, quietMs: 60_001 }], ['wait_shell', { ...at, timeoutMs: 100_001 }], ['wait_shell', { ...at, text: [''] }],
    ['wait_shell', { ...at, text: 'x' }], ['wait_shell', { ...at, since: 1 }],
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
  assert.equal((await h.use('main', 'type_shell', { shell: s.shell, text: 'a', keys: [] })).position, 0);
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
  assert.deepEqual([full.fullScreen, full.text, full.cursor], [true, '\n\n   app', { row: 3, col: 7 }]);
  const since = await h.use('main', 'read_shell', { shell: s.shell, since: screen.position });
  assert.deepEqual([since.view, since.text, since.cursor, since.missed], ['output', 'app', null, false]);
}));

test('an unfinished user line blocks agents\' typing, before the send and for good, and Enter frees it', withTools(async (h) => {
  const s = await h.openAs('main');
  const c = await page(h, s);
  await userTypes(h, s, c, 'half');
  assert.equal((await h.use('main', 'list_shells')).shells[0].userLine, true);
  const r = await h.use('main', 'type_shell', { shell: s.shell, text: 'AGENT\n' });
  assert.equal(r.code, 'USER_TYPING');
  assert.equal(r.details.shell, s.shell);
  c.ws.close();
  await until(() => c.closed !== null, 2000, 'the page to leave');
  assert.equal((await h.use('main', 'type_shell', { shell: s.shell, text: 'AGENT\n' })).code, 'USER_TYPING', 'an abandoned line still blocks');
  const again = await page(h, s);
  await userTypes(h, s, again, '\r');
  assert.equal(h.typed(s.term), 'half\r', 'a refused call sent something');
  assert.equal((await h.use('main', 'type_shell', { shell: s.shell, text: 'ok' })).code, undefined);
  await until(() => h.typed(s.term) === 'half\rok', 2000, 'the agent\'s text');
}));

test('leaving a full-screen program with one key lets agents type again', withTools(async (h) => {
  const s = await h.openAs('main');
  const c = await page(h, s);
  await h.print(s, 'x\x1b[?1049h');
  await userTypes(h, s, c, 'q');
  assert.equal((await h.use('main', 'type_shell', { shell: s.shell, text: 'a' })).code, 'USER_TYPING');
  await h.print(s, '\x1b[?1049l$');
  assert.equal((await h.use('main', 'type_shell', { shell: s.shell, text: 'a' })).code, undefined);
}));

test('reading, typing and waiting leave the browser attached', withTools(async (h) => {
  const s = await h.openAs('main');
  const c = await page(h, s);
  await h.use('main', 'read_shell', { shell: s.shell });
  await h.use('main', 'type_shell', { shell: s.shell, text: 'a' });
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
      for (const [tool, args] of [['list_shells', {}], ['read_shell', { shell: s.shell }], ['read_shell', { shell: s.shell, since: 0 }], ['type_shell', { shell: s.shell, text: 'a' }], ['wait_shell', { shell: s.shell, timeoutMs: 1 }]]) {
        seen.push(JSON.stringify(await callTool(h.plugin.port, 'main', tool, args, { format })));
      }
    }
    assert.doesNotMatch(seen.join('\n'), /hunter2/);
  }, { log })();
  assert.doesNotMatch(logged.join('\n'), /hunter2/);
});

test('an ended shell takes no input but can still be read and closed', withTools(async (h) => {
  const s = await h.openAs('main');
  await h.print(s, 'last words');
  s.term.ws.send(JSON.stringify({ type: 'exit', code: 3, signal: null }));
  await until(async () => (await h.rows())[0].state.kind === 'exited', 2000, 'the exit');
  assert.equal((await h.use('main', 'type_shell', { shell: s.shell, text: 'a' })).code, 'SHELL_NOT_RUNNING');
  const r = await h.use('main', 'read_shell', { shell: s.shell });
  assert.deepEqual([r.text, r.state], ['last words', { kind: 'exited', code: 3, signal: null, error: null }]);
  assert.equal((await h.use('main', 'close_shell', { shell: s.shell })).closed, true);
}));

test('close_shell ends an agent\'s shell and refuses one the user opened', withTools(async (h) => {
  const mine = await h.openAs('main');
  const users = await h.openAsUser('alpha', null, 'type');
  assert.equal((await h.use('main', 'close_shell', { shell: users.shell })).code, 'SHELL_USER_OPENED');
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
