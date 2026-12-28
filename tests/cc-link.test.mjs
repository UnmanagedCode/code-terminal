import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCcLink } from '../lib/ccLink.js';
import { startFakeCc } from './fakeCc.mjs';
import { fakeClock, quietLog, until } from './helpers.mjs';

async function withLink(fn) {
  const fake = await startFakeCc();
  const clock = fakeClock();
  const link = createCcLink({ url: fake.url, log: quietLog, clock });
  let hints = 0;
  try {
    link.open(() => { hints++; });
    await fn({ fake, clock, link, hints: () => hints, hinted: (n) => until(() => hints === n, 2000, `${n} hints, not ${hints}`) });
  } finally {
    link.close();
    await fake.close();
  }
}

// Invariant: the caller is told after every connect and every change of cc's session list, over a socket with no Origin.
test('a hint on open and on each instances frame, with no Origin', () => withLink(async ({ fake, hinted }) => {
  await hinted(1);
  assert.equal(fake.linkOpens[0].headers.origin, undefined);
  fake.hint();
  await hinted(2);
  for (const ws of fake.links) ws.send(JSON.stringify({ t: 'projects' }));
  fake.hint();
  await hinted(3);
}));

// Invariant: a lost connection is retried, with growing delays up to the cap, and nothing after close.
test('a dropped connection is retried with backoff, which a successful connect resets', () => withLink(async ({ fake, clock, link, hinted }) => {
  await hinted(1);
  for (const n of [2, 3]) {
    fake.drop();
    await until(() => clock.pending() === 1, 2000, 'the retry timer');
    clock.advance(299);
    assert.equal(clock.pending(), 1, 'not before 300 ms');
    clock.advance(1);
    await hinted(n);
  }
  link.close();
  await until(() => fake.links.size === 0, 2000, 'the socket to close');
  assert.equal(clock.pending(), 0);
}));

test('while cc is away the delay doubles up to 8 s', async () => {
  const fake = await startFakeCc();
  const url = fake.url;
  await fake.close();
  const delays = [];
  const clock = fakeClock();
  const link = createCcLink({ url, log: quietLog, clock: { ...clock, setTimeout: (fn, ms) => { delays.push(ms); return clock.setTimeout(fn, ms); } } });
  link.open(() => {});
  for (let i = 0; i < 7; i++) {
    await until(() => clock.pending() === 1, 2000, 'the retry timer');
    clock.advance(delays.at(-1));
  }
  link.close();
  assert.deepEqual(delays.slice(0, 7), [300, 600, 1200, 2400, 4800, 8000, 8000]);
});

// Invariant: closing during the reconnect delay leaves no timer, so no later connection and no hint.
test('closing during the reconnect delay leaves nothing running', () => withLink(async ({ fake, clock, link, hints, hinted }) => {
  await hinted(1);
  fake.drop();
  await until(() => clock.pending() === 1, 2000, 'the retry timer');
  link.close();
  assert.equal(clock.pending(), 0);
  clock.advance(60_000);
  assert.deepEqual([clock.pending(), fake.linkOpens.length, hints()], [0, 1, 1]);
}));

test('opening an open link makes no second connection', () => withLink(async ({ fake, link, hinted }) => {
  let others = 0;
  link.open(() => { others++; });
  await hinted(1);
  link.open(() => { others++; });
  // A round trip on the first socket: a second one would have connected by now.
  fake.hint();
  await hinted(2);
  assert.deepEqual([fake.linkOpens.length, fake.links.size, others], [1, 1, 0]);
}));
