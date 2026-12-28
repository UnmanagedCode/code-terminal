// The `io` upgrade over real sockets: what the URL says reaches the session's attach decision.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { CC_HOST, CC_ORIGIN, attach, toolHarness, until, upgrade } from './helpers.mjs';

let h;
before(async () => { h = await toolHarness(); });
after(async () => { await h.close(); });

const helloOf = (client) => until(() => client.text.find((m) => m.type === 'hello'), 5000, 'hello');
const closed = (client) => until(() => client.closed, 5000, 'the close');

// Invariant: a refusal is an upgrade, then `detached`, then 4000, with no `hello`.
// Invariant: `connection` and `takeover=1` in the URL decide who gets the shell.
test('connection and takeover=1 in the URL reach the decision', async () => {
  const { shell } = await h.openAsUser();
  const dial = (options) => attach(h.plugin.port, shell, options);
  const first = await dial();
  const { connection } = await helloOf(first);

  const refused = await dial();
  assert.equal(refused.status, 101);
  assert.equal(await closed(refused), 4000);
  assert.deepEqual(refused.text, [{ type: 'detached' }]);
  assert.equal(refused.bytes.length, 0);

  const back = await dial({ connection });
  assert.equal((await helloOf(back)).connection, connection);
  assert.equal(await closed(first), 4000);

  const taken = await dial({ takeover: true });
  assert.notEqual((await helloOf(taken)).connection, connection);
  assert.equal(await closed(back), 4000);
});

// Invariant: no value of `takeover` but `1` takes a shell.
test('a takeover value other than 1 is no takeover', async () => {
  const { shell } = await h.openAsUser();
  const active = await attach(h.plugin.port, shell);
  await helloOf(active);
  for (const value of ['0', 'true', '']) {
    let code = null;
    await upgrade(h.plugin.port, `/api/sessions/${shell}/io?cols=80&rows=24&takeover=${value}`, { host: CC_HOST, origin: CC_ORIGIN }, (ws) => {
      ws.on('close', (c) => { code = c; });
    });
    await until(() => code, 5000, 'the close');
    assert.equal(code, 4000, `takeover=${value}`);
  }
  assert.equal(active.closed, null);
});

// Invariant: an attached page hears who observes with hello and at each change.
test('observers come with hello and as messages', async () => {
  const s = await h.openAs('main');
  const observe = (args) => h.use('main', 'observe_shell', { shell: s.shell, ...args });
  await observe({ wake: 'output' });
  const page = await attach(h.plugin.port, s.shell);
  const one = [{ id: 'main', label: 'main', paused: false }];
  assert.deepEqual((await helloOf(page)).observers, one);
  await observe({ stop: true });
  await observe({ wake: 'output' });
  await until(() => page.text.filter((m) => m.type === 'observers').length === 2);
  assert.deepEqual(page.text.filter((m) => m.type === 'observers').map((m) => m.observers), [[], one]);
});
