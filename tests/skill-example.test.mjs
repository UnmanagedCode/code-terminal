// The skill's run_code example, as written there, on a real `more`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openTools, which } from './realShells.mjs';

const skill = fs.readFileSync(new URL('../claude/skills/shared-terminals/SKILL.md', import.meta.url), 'utf8');
const [example, search] = [...skill.matchAll(/```js\n([\s\S]*?)```/g)].map((m) => m[1]);
const AsyncFunction = (async () => {}).constructor;

const skip = which('more') ? false : 'more is not on PATH';
for (const [what, errors, want] of [
  ['the first page with an error', [130, 131, 280], ['line 130 ERROR', 'line 131 ERROR']],
  ['nothing when the log has none', [], []],
]) {
  test(`the skill's example pages to the error lines: ${what}`, { skip, timeout: 60_000 }, async () => {
    const s = await openTools('bash');
    try {
      fs.writeFileSync(path.join(s.home, 'log'), Array.from({ length: 300 }, (_, i) => `line ${i}${errors.includes(i) ? ' ERROR' : ''}\n`).join(''));
      await s.use('type_shell', { text: 'more log\n' });
      const cc = { code_terminal: { type_shell: ({ shell: _shell, ...args }) => s.use('type_shell', args) } };
      assert.deepEqual(await new AsyncFunction('cc', example)(cc), want);
    } finally { s.close(); }
  });
}

// Invariant: the search reads a long output in pieces and finds every line in it, those a piece boundary cuts included.
test("the skill's second example searches a long output in pieces", { timeout: 60_000 }, async () => {
  const s = await openTools('bash');
  try {
    // Over 1,000,000 characters, so that there is a second piece, and within what the log keeps.
    fs.writeFileSync(path.join(s.home, 'log'), Array.from({ length: 10_300 }, (_, i) => `line ${i}${i % 100 === 0 ? ' ERROR' : ''}`.padEnd(99, '.') + '\n').join(''));
    await s.use('type_shell', { text: 'cat log\n', timeoutMs: 30_000 });
    let reads = 0;
    const cc = { code_terminal: { read_shell: ({ shell: _shell, ...args }) => { reads++; return s.use('read_shell', args); } } };
    const r = await new AsyncFunction('cc', search)(cc);
    assert.equal(reads, 2);
    assert.equal(r.since, s.session.output.end);
    // The last fifty error lines: every hundredth of the file, up to line 10200.
    assert.deepEqual(r.hits.map((l) => Number(l.split(' ')[1])), Array.from({ length: 50 }, (_, i) => 5300 + i * 100));
  } finally { s.close(); }
});
