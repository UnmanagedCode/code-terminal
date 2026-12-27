import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RETRY_MS } from '../lib/observerPost.js';
import { Refusal } from '../lib/refusal.js';
import { readSeen, rig } from './observerRig.mjs';

const NOTICE = 'Automatic message from Code Terminal, not from the user. Your read buffer for shell `s1` is full: positions 0 to 200 are waiting to be consumed. The terminal is paused until then.';

async function flooded(model = {}) {
  const r = rig({ maxChars: 100 });
  Object.assign(r.rows[0], model);
  const s = r.shell('s1', { marks: false });
  r.observe(s);
  return { r, s };
}

// Invariant: the notice has its exact text, goes alone, once per pause.
test('the buffer-full notice goes alone and once per pause', async () => {
  const { r, s } = await flooded();
  await r.idle();
  await s.print('x'.repeat(200));
  assert.deepEqual(r.messages(), [NOTICE]);
  await s.print('more');
  await r.idle();
  assert.deepEqual(r.messages(), []);
  r.observers.delivered(readSeen(s, { from: 0, position: s.end }), [[0, s.end]]);
  await s.print('y'.repeat(200));
  assert.equal(r.messages().length, 1, 'a new pause, a new notice');
});

// Invariant: a notice reaches a session mid-turn only where its model takes a message then; otherwise it waits for idle.
test('the notice is sent mid-turn only where the model takes it', async () => {
  const custom = (midTurnSteering) => ({ customModels: [{ backend: 'b', model: 'm', midTurnSteering }], ollamaCloudModels: [{ model: 'm', midTurnSteering: !midTurnSteering }] });
  for (const [name, row, models, takes] of [
    ['claude', { backend: 'claude' }, custom(false), true],
    ['a custom model that does not', { backend: 'b', model: 'm' }, custom(false), false],
    ['a custom model that does', { backend: 'b', model: 'm' }, custom(true), true],
    ['an ollama model that does not', { backend: 'o', model: 'm' }, custom(true), false],
    ['an ollama model that does', { backend: 'o', model: 'm' }, custom(false), true],
    ['an unknown model', { backend: 'o', model: 'other' }, custom(false), true],
  ]) {
    const { r, s } = await flooded(row);
    r.models = models;
    await s.print('x'.repeat(200));
    assert.deepEqual(r.messages(), takes ? [NOTICE] : [], name);
    await r.idle();
    assert.deepEqual(r.messages(), takes ? [] : [NOTICE], name);
  }
});

// Invariant: an observer that ends its turn without reading is still woken once with the news.
test('after the notice the held news still comes once', async () => {
  const r = rig({ maxChars: 100 });
  const s = r.shell('s1', { marks: false });
  r.observe(s, { wake: 'output', quietMs: 100 });
  await s.print('x'.repeat(200));
  await r.advance(100);
  assert.equal(r.messages().length, 1);
  await r.idle();
  assert.match(r.messages()[0], /running: new output\./);
  await r.idle();
  assert.deepEqual(r.messages(), []);
});

test('news during a turn comes as one message after it, and a rewind is neither an end nor the time to send', async () => {
  const r = rig();
  const s = r.shell();
  r.observe(s);
  await s.run('one\n');
  await r.status('obs', 'exited', { rewriteBlocksPrompts: true });
  await r.status('obs', 'idle', { rewriteBlocksPrompts: true });
  await s.run('two\n');
  assert.deepEqual(r.messages(), []);
  assert.equal(r.observers.observing('obs', 's1'), true);
  await r.status('obs', 'idle', { rewriteBlocksPrompts: false });
  const [text, ...more] = r.messages();
  assert.deepEqual(more, []);
  assert.ok(text.includes('one\n') && text.includes('two\n'), text);
});

test('a crashed session is an end', async () => {
  const r = rig();
  const s = r.shell();
  r.observe(s);
  await r.status('obs', 'crashed');
  assert.equal(r.observers.observing('obs', 's1'), false);
});

// Invariant: a message cc did not confirm is sent again, with nothing lost.
test('a refused or unknown send is repeated after RETRY_MS or at the next listing change', async () => {
  for (const [name, again] of [['after RETRY_MS', (r) => r.advance(RETRY_MS)], ['on a listing change', (r) => r.hint()]]) {
    for (const code of ['SEND_REFUSED', 'HOST_TIMEOUT']) {
      const r = rig();
      const s = r.shell();
      r.observe(s);
      r.send = () => { throw new Refusal(502, code, 'no'); };
      await r.idle();
      await s.run('kept\n');
      assert.equal(r.messages().length, 1, `${name} ${code}`);
      await s.run('later\n');
      assert.deepEqual(r.messages(), [], 'not before then');
      r.send = () => {};
      await again(r);
      const [text] = r.messages();
      assert.ok(text.includes('kept\n') && text.includes('later\n'), `${name} ${code}: ${text}`);
      await r.advance(RETRY_MS);
      await r.hint();
      assert.deepEqual(r.messages(), []);
    }
  }
});

test('output that arrives while a message is in flight is the next news', async () => {
  const r = rig();
  const s = r.shell();
  r.observe(s);
  let release;
  r.send = () => new Promise((done) => { release = done; });
  await r.idle();
  await s.run('first\n');
  await s.run('second\n');
  assert.equal(r.messages().length, 1, 'one send at a time');
  r.send = () => {};
  release();
  await r.settle();
  const [text] = r.messages();
  assert.ok(text.includes('second\n') && !text.includes('first\n'), text);
});

test('a refetch that fails is tried again', async () => {
  const r = rig();
  const s = r.shell();
  r.observe(s);
  await r.idle();
  const real = r.listing;
  r.listing = async () => { throw new Error('cc is away'); };
  await s.run('x\n');
  assert.deepEqual(r.messages(), []);
  r.listing = real;
  await r.advance(RETRY_MS);
  assert.equal(r.messages().length, 1);
});

// Invariant: hints that arrive while the list is being fetched lead to one more fetch, not one each.
test('hints during a refetch are combined', async () => {
  const r = rig();
  const s = r.shell();
  r.observe(s);
  await r.settle();
  const waiting = [];
  r.listing = () => new Promise((done) => waiting.push(() => done(structuredClone(r.rows))));
  r.fetches = 0;
  for (let i = 0; i < 10; i++) r.link.hint();
  await r.settle();
  assert.equal(r.fetches, 1);
  waiting.shift()();
  await r.settle();
  assert.equal(r.fetches, 2);
  waiting.shift()();
  await r.settle();
  assert.equal(r.fetches, 2);
});
