// A set of output positions, as ranges: what an observer consumed or was told
// (docs/observing.md). Everything before the position it starts at is in it.
export class Covered {
  // [from, to) pairs, in order, neither overlapping nor adjacent.
  #ranges;

  constructor(start) { this.#ranges = [[0, start]]; }

  // The lowest position not in the set.
  get next() { return this.#ranges[0][1]; }

  add(from, to) {
    if (to <= from) return;
    const before = this.#ranges.filter(([, b]) => b < from);
    const after = this.#ranges.filter(([a]) => a > to);
    const merged = this.#ranges.slice(before.length, this.#ranges.length - after.length);
    this.#ranges = [...before, [Math.min(from, merged[0]?.[0] ?? from), Math.max(to, merged.at(-1)?.[1] ?? to)], ...after];
  }

  // The ranges below `to` that are not in the set, in order.
  gaps(to) {
    const gaps = [];
    for (let i = 0; i < this.#ranges.length; i++) {
      const from = this.#ranges[i][1];
      const end = Math.min(to, this.#ranges[i + 1]?.[0] ?? to);
      if (from < end) gaps.push([from, end]);
    }
    return gaps;
  }
}
