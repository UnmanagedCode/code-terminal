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
  await r.turn(); // The session reads it.
  await r.observers.delivered(readSeen(s, { from: 0, position: s.end }), [[0, s.end]]);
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

// Invariant: while its news waits for a turn to end, output costs no request to cc; cc's hint ends the wait.
test('held news waits for the hint, not for more output', async () => {
  const r = rig();
  const s = r.shell('s1', { marks: false });
  r.observe(s, { wake: 'output', quietMs: 100 });
  await s.print('one\n');
  await r.advance(100);
  const before = r.fetches;
  for (let i = 0; i < 50; i++) await s.print(`${i}\n`);
  await r.advance(60_000);
  assert.equal(r.fetches, before);
  await r.idle();
  assert.equal(r.messages().length, 1);
});

// Invariant: a pause reaches a session that can take the notice mid-turn, even while its news waits.
test('a pause is told while the news waits', async () => {
  const r = rig({ maxChars: 100 });
  const s = r.shell('s1', { marks: false });
  r.observe(s, { wake: 'output', quietMs: 10 });
  await s.print('x\n');
  await r.advance(10);
  assert.deepEqual(r.messages(), []);
  await s.print('y'.repeat(200));
  assert.match(r.messages()[0], /read buffer .* is full/);
});

// Invariant: a session that ended is noticed even when the refetch after its hint failed and no other hint comes.
test('a failed look at the list is tried again', async () => {
  const r = rig({ maxChars: 100 });
  const s = r.shell('s1', { marks: false });
  r.observe(s);
  await r.settle();
  await s.print('x'.repeat(200));
  assert.equal(r.observers.paused('obs', 's1'), true);
  const listing = r.listing;
  r.rows.splice(0, 1);
  r.listing = async () => { throw new Error('down'); };
  await r.hint();
  assert.equal(r.observers.observing('obs', 's1'), true);
  r.listing = listing;
  await r.advance(RETRY_MS);
  assert.equal(r.observers.observing('obs', 's1'), false);
});

// Invariant: what a message on its way tells is not told again by the ending that overtakes it.
test('a shell that ends while a message is in flight does not repeat it', async () => {
  const r = rig();
  const s = r.shell();
  r.observe(s);
  let arrive;
  r.send = () => new Promise((done) => { arrive = done; });
  await r.idle();
  await s.run('built\n');
  await s.exit(0);
  r.send = () => {};
  arrive();
  await r.settle();
  const [first, second] = r.messages();
  assert.match(first, /Exit code 0[^]*built/);
  assert.match(second, /has ended/);
  assert.doesNotMatch(second, /built|Exit code 0, output/);
});

// Invariant: a command whose result the observer got while a message was being built does not break the message.
test('finished commands taken during the screen flush leave the rest of the message', async () => {
  const r = rig();
  const a = r.shell('s1');
  const b = r.shell('s2', { marks: false });
  r.observe(a);
  r.observe(b, { wake: 'output', quietMs: 10 });
  await a.run('built\n');
  await b.print('tick\n');
  await r.advance(10);
  let release;
  const flush = b.session.flush.bind(b.session);
  // Holds only the call that takes a screen; the rig's own flushes go on.
  b.session.flush = (look) => (look ? new Promise((done) => { release = () => done(flush(look)); }) : flush());
  await r.idle();
  assert.ok(release, 'the message is being built');
  b.session.flush = flush;
  await r.turn(); // The session calls a tool before the message is built.
  await r.observers.delivered(readSeen(a, { mode: 'skip', from: null, position: a.end }), []);
  release();
  await r.settle();
  assert.equal(r.log.length, 0, r.log.join());
  const [text] = r.messages();
  assert.match(text, /tick/);
  assert.doesNotMatch(text, /built/);
});

// Invariant: a session that observes again is not told afterwards that its observing was stopped.
test('registering again drops the ending that was not told yet', async () => {
  const r = rig();
  const s = r.shell('s1', { marks: false });
  r.observe(s);
  r.observers.userStop('s1', 'obs');
  await r.settle();
  r.observe(s);
  await r.idle();
  assert.deepEqual(r.messages(), []);
});

// Invariant: the page shows the session's name as cc lists it now.
test('a renamed session shows its new name', async () => {
  const r = rig();
  const s = r.shell();
  r.observe(s, { label: 'old name' });
  r.rows[0].displayLabel = 'new name';
  await r.hint();
  assert.equal(s.session.info.observers[0].label, 'new name');
});

// Makes the next send hang; the returned function confirms it, and sends after it go through at once.
function holdSend(r) {
  let release;
  r.send = () => new Promise((done) => { release = done; });
  return async () => {
    assert.ok(release, 'a send is under way');
    r.send = () => {};
    release();
    await r.settle();
  };
}

// Invariant: output that came while a message was sent wakes afterwards, whether its silence ended during the send or not.
test('output during a send wakes the observer afterwards without printing again', async () => {
  for (const silentDuringSend of [false, true]) {
    const r = rig();
    const s = r.shell('s1', { marks: false });
    r.observe(s, { wake: 'output', quietMs: 100 });
    await r.idle();
    const release = holdSend(r);
    await s.print('first\n');
    await r.advance(100);
    r.messages();
    await s.print('second\n');
    if (silentDuringSend) await r.advance(100);
    await release();
    if (!silentDuringSend) await r.advance(100);
    const [text, ...more] = r.messages();
    assert.match(text, /second/, `${silentDuringSend}`);
    assert.doesNotMatch(text, /first/);
    assert.deepEqual(more, []);
  }
});

// Invariant: a hint that comes while a send runs is acted on after it, so no second hint is needed.
test('a turn that ends during a running send gets its news without another hint', async () => {
  const r = rig({ maxChars: 100 });
  Object.assign(r.rows[0], { backend: 'b', model: 'm' });
  const s = r.shell('s1', { marks: false });
  r.observe(s);
  await r.settle();
  let answer;
  r.cc.modelSettings = () => new Promise((done) => { answer = () => done({ customModels: [{ backend: 'b', model: 'm', midTurnSteering: false }], ollamaCloudModels: [] }); });
  await s.print('x'.repeat(200));
  assert.ok(answer, 'the send is deciding, on a row that is mid-turn');
  await r.idle();
  answer();
  await r.settle();
  assert.match(r.messages().join(), /read buffer .* is full/);
});

test('observing one shell keeps the untold ending of another', async () => {
  const r = rig();
  const a = r.shell('s1');
  const b = r.shell('s2');
  r.observe(a);
  r.observers.userStop('s1', 'obs');
  await r.settle();
  r.observe(b);
  await r.idle();
  assert.match(r.messages().join(), /Shell `s1`: the user stopped your observing/);
});

// Invariant: a listing asked for while one is under way is fetched after the question, never answered from the older one.
test('an answer is judged by rows fetched after it, not by a fetch already under way', async () => {
  const r = rig();
  const s = r.shell('s1', { marks: false });
  r.observe(s);
  await s.print('abc\n');
  const fetches = [];
  r.listing = () => {
    const rows = structuredClone(r.rows);
    return new Promise((done) => fetches.push(() => done(rows)));
  };
  r.link.hint();
  r.rows[0].status = 'idle';
  const counted = r.observers.delivered(readSeen(s, { from: 0, position: s.end }), [[0, s.end]]);
  for (let i = 0; i < 3; i++) {
    await r.settle();
    fetches.shift()?.();
  }
  await counted;
  assert.equal(r.observers.held('obs', 's1').from, 0);
});

// Invariant: when the listing fails as a session ends, the retry alone ends its observing: there is nothing to send that would.
test('a failed look is retried also when there is nothing to send', async () => {
  const r = rig();
  const s = r.shell();
  r.observe(s);
  await r.settle();
  const listing = r.listing;
  r.rows.splice(0, 1);
  r.listing = async () => { throw new Error('down'); };
  await r.hint();
  assert.equal(r.observers.observing('obs', 's1'), true);
  r.listing = listing;
  await r.advance(RETRY_MS);
  assert.equal(r.observers.observing('obs', 's1'), false);
});

// Invariant: a notice confirmed after its pause ended counts for that pause only.
test('a late confirmed notice does not silence the next pause', async () => {
  for (const nextBegunAlready of [false, true]) {
    const r = rig({ maxChars: 100 });
    const s = r.shell('s1', { marks: false });
    r.observe(s);
    const release = holdSend(r);
    await s.print('x'.repeat(200));
    assert.equal(r.messages().length, 1);
    await r.observers.delivered(readSeen(s, { from: 0, position: s.end }), [[0, s.end]]);
    assert.equal(r.observers.paused('obs', 's1'), false);
    if (nextBegunAlready) await s.print('y'.repeat(200));
    await release();
    if (!nextBegunAlready) await s.print('y'.repeat(200));
    const [text, ...more] = r.messages();
    assert.match(text, /positions 200 to 400/, `${nextBegunAlready}`);
    assert.deepEqual(more, []);
  }
});

test('an observation that ends while its message is built is reported once', async () => {
  const r = rig();
  const s = r.shell('s1', { marks: false });
  r.observe(s, { wake: 'output', quietMs: 10 });
  await s.print('tick\n');
  await r.advance(10);
  let release;
  const flush = s.session.flush.bind(s.session);
  s.session.flush = (look) => (look ? new Promise((done) => { release = () => done(flush(look)); }) : flush());
  await r.idle();
  assert.ok(release, 'the message is being built');
  s.session.flush = flush;
  r.observers.userStop('s1', 'obs');
  release();
  await r.settle();
  await r.idle();
  const [text, ...more] = r.messages();
  assert.deepEqual(more, []);
  assert.equal(text.match(/Shell `s1`/g).length, 1, text);
  assert.match(text, /the user stopped your observing/);
});

// Invariant: once held news was sent, the session no longer waits: later output wakes it with no hint from cc.
test('after held news was sent, later output wakes without a hint', async () => {
  const r = rig();
  const s = r.shell('s1', { marks: false });
  r.observe(s, { wake: 'output', quietMs: 100 });
  await s.print('held\n');
  await r.advance(100);
  assert.deepEqual(r.messages(), [], 'held during the turn');
  await r.idle();
  assert.equal(r.messages().length, 1);
  await s.print('later\n');
  await r.advance(100);
  assert.match(r.messages().join(), /later/);
});
