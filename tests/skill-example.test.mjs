// The skill's run_code example, as written there, on a real `more`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openTools, which } from './realShells.mjs';

const skill = fs.readFileSync(new URL('../claude/skills/shared-terminals/SKILL.md', import.meta.url), 'utf8');
const [, example] = /```js\n([\s\S]*?)```/.exec(skill);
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
