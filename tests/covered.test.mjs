import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Covered } from '../lib/covered.js';

// Invariant: whatever order and overlap ranges are added in, `next` is the lowest position not added and `gaps` are exactly the positions not added.
test('ranges added out of order and overlapping merge', () => {
  const c = new Covered(10);
  assert.equal(c.next, 10);
  assert.deepEqual(c.gaps(25), [[10, 25]]);
  assert.deepEqual(c.gaps(5), []);
  c.add(20, 30);
  c.add(40, 50);
  assert.equal(c.next, 10);
  assert.deepEqual(c.gaps(60), [[10, 20], [30, 40], [50, 60]]);
  assert.deepEqual(c.gaps(45), [[10, 20], [30, 40]]);
  c.add(25, 42); // Over two ranges and the gap between.
  assert.deepEqual(c.gaps(60), [[10, 20], [50, 60]]);
  c.add(10, 15);
  assert.equal(c.next, 15);
  c.add(15, 20); // Adjacent on both sides.
  assert.equal(c.next, 50);
  c.add(0, 5);
  c.add(70, 70); // Empty.
  assert.deepEqual(c.gaps(80), [[50, 80]]);
  c.add(0, 100);
  assert.equal(c.next, 100);
  assert.deepEqual(c.gaps(100), []);
});

test('every order of adding gives the same set', () => {
  const ranges = [[2, 4], [6, 9], [3, 7], [12, 13], [9, 10]];
  const orders = (rest) => (rest.length === 0 ? [[]] : rest.flatMap((r, i) => orders(rest.toSpliced(i, 1)).map((o) => [r, ...o])));
  for (const order of orders(ranges)) {
    const c = new Covered(1);
    for (const [a, b] of order) c.add(a, b);
    assert.deepEqual([c.next, c.gaps(15)], [1, [[1, 2], [10, 12], [13, 15]]], JSON.stringify(order));
  }
});
