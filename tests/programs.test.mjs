// The shell tools on real programs, on a pty: what one call types, and what it gives back.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { until } from './helpers.mjs';
import { VIEWS } from '../lib/toolViews.js';
import { SHELLS, openTools, skipWithout, which } from './realShells.mjs';

// The `since` an agent finds in the first line of the text view.
const sinceShown = (r) => Number(/^.*, since (\d+)/.exec(VIEWS.type_shell(r))?.[1]);

for (const name of Object.keys(SHELLS)) {
  const it = (what, fn, { skip = false, still = false } = {}) => test(`${name}: ${what}`, { skip }, async () => {
    const s = await openTools(name, { still });
    try { await fn(s); } finally { s.close(); }
  });
  const needs = (bin) => ({ skip: which(bin) ? false : `${bin} is not on PATH` });

  describe(name, { skip: skipWithout(name), concurrency: 6, timeout: 60_000 }, () => {
    it('a finished command gives its exit code and output, at once', async (s) => {
      const r = await s.use('type_shell', { text: 'echo out; (exit 7)\n', quietMs: 30_000 });
      assert.deepEqual([r.reason, r.commands, r.running, r.view], ['command', [{ exitCode: 7, output: 'out\n' }], false, 'output']);
      assert.ok(r.text.includes('echo out'), 'the output holds the echo of the line too');
    });

    it('a command that outlasts the silence is running, and wait_shell from the returned since gets its result', async (s) => {
      const r = await s.use('type_shell', { text: 'read -r x; (exit 4)\n', quietMs: 100 });
      assert.deepEqual([r.reason, r.running, r.commands], ['quiet', true, []]);
      const wait = s.use('wait_shell', { command: true, since: r.since });
      s.agent('\r');
      const end = await wait;
      assert.deepEqual([end.reason, end.commands.map((c) => c.exitCode)], ['command', [4]]);
    });

    it('a program started and answered in one call is reached by the returned since', async (s) => {
      const r = await s.use('type_shell', { steps: [{ text: 'read -r x; read -r y; echo "got $x"; (exit 5)\n' }, { text: 'yes\n', quietMs: 100 }] });
      assert.deepEqual([r.sent, r.running], [2, true]);
      const wait = s.use('wait_shell', { command: true, since: r.since });
      s.agent('\r');
      const end = await wait;
      assert.deepEqual([end.reason, end.commands.map((c) => c.exitCode)], ['command', [5]]);
      assert.match(end.commands[0].output, /got yes\n$/);
    });

    it('a shell that ends in the middle of the steps stops the rest', async (s) => {
      const r = await s.use('type_shell', { steps: [{ text: 'echo a\n' }, { text: 'exit 3\n', quietMs: 5000 }, { text: 'echo never\n' }] });
      assert.deepEqual([r.reason, r.sent, r.unsent, r.state.code, r.running], ['exit', 2, 1, 3, false]);
      assert.deepEqual(r.commands, [{ exitCode: 0, output: 'a\n' }]);
    });

    it('a full-screen program gives its screen', async (s) => {
      const r = await s.use('type_shell', { text: "printf '\\033[?1049hon screen'; read x; printf '\\033[?1049l'\n" });
      assert.deepEqual([r.view, r.fullScreen, r.running, r.text.trim()], ['screen', true, false, 'on screen']);
      const end = await s.use('type_shell', { keys: ['Enter'] });
      assert.deepEqual([end.reason, end.fullScreen], ['quiet', false]);
      assert.deepEqual((await s.use('wait_shell', { command: true, since: r.since })).commands.map((c) => c.exitCode), [0]);
    });

    it('a full-screen program started and answered in one call gives its result to a wait from since', async (s) => {
      const r = await s.use('type_shell', { steps: [{ text: "printf '\\033[?1049h'; read x; read y; printf '\\033[?1049l'; (exit 6)\n" }, { text: 'a\n' }] });
      assert.deepEqual([r.fullScreen, r.running], [true, false]);
      s.agent('\r');
      await s.prompt(r.since);
      const end = await s.use('wait_shell', { command: true, since: r.since });
      assert.deepEqual([end.reason, end.commands.map((c) => c.exitCode)], ['command', [6]]);
    });

    it('the since in the text view gets the exit code of a full-screen program', async (s) => {
      const r = await s.use('type_shell', { text: "printf '\\033[?1049h'; read x; printf '\\033[?1049l'; (exit 6)\n" });
      assert.equal(r.fullScreen, true);
      const since = sinceShown(r);
      s.agent('\r');
      await s.prompt(since);
      const end = await s.use('wait_shell', { command: true, since });
      assert.deepEqual([end.reason, end.commands.map((c) => c.exitCode)], ['command', [6]]);
    });

    it('the since in the text view finds what input typed into a nested shell prints, before and after the wait begins', async (s) => {
      await s.use('type_shell', { text: 'sh\n', quietMs: 300 });
      const r = await s.use('type_shell', { text: "echo ea''rly; read x; echo la''te\n" });
      assert.deepEqual([r.reason, r.untracked], ['quiet', 'program-running']);
      const since = sinceShown(r);
      assert.equal((await s.use('wait_shell', { text: ['early'], since })).match?.beforeCall, true);
      const wait = s.use('wait_shell', { text: ['late'], since });
      s.agent('\r');
      assert.equal((await wait).reason, 'text');
    });

    // Only bash: zsh prints around its prompt, so the two inputs get different positions.
    for (const [when, line, exitCode] of name !== 'bash' ? [] : [
      ['before', "printf '\\033[?1049h'; read x; read y; printf '\\033[?1049l'; (exit 6)\n", 6],
      ['after', 'read x; read y; (exit 5)\n', 5],
    ]) {
      it(`a silent program answered at the position it was started at gives its exit code when it finishes ${when} the wait begins`, async (s) => {
        await s.use('type_shell', { text: "PS1=''; stty -echo; set +o emacs; set +o vi\n" });
        const { sent, commands, since } = await s.use('type_shell', { steps: [{ text: line, quietMs: 500 }, { text: 'a\n' }] });
        assert.deepEqual([sent, commands, since], [2, [], s.session.output.end], 'nothing was printed');
        const finish = () => s.agent('\r');
        if (when === 'before') {
          finish();
          await until(() => s.session.commands.status(s.session.commands.recordAt(since)).done, 10_000, 'the end of the command');
        }
        const wait = s.use('wait_shell', { command: true, since });
        if (when === 'after') finish();
        const end = await wait;
        assert.deepEqual([end.reason, end.commands.map((c) => c.exitCode)], ['command', [exitCode]]);
      });
    }

    it('a command typed at an empty prompt right after clear is running and gives output', async (s) => {
      await s.use('type_shell', { text: "PS1=''; clear\n" });
      const r = await s.use('type_shell', { text: 'read -r x\n' });
      assert.deepEqual([r.reason, r.running, r.view], ['quiet', true, 'output']);
      s.agent('\r');
    }, needs('clear'));

    it('more finds a pattern when / and the pattern are two steps', async (s) => {
      fs.writeFileSync(path.join(s.home, 'log'), Array.from({ length: 300 }, (_, i) => `line ${i}${i === 200 ? ' NEEDLE' : ''}\n`).join(''));
      const r = await s.use('type_shell', { steps: [{ text: 'more log\n' }, { text: '/' }, { text: 'NEEDLE\n' }] });
      assert.match(r.text, /line 200 NEEDLE\n/);
      assert.match(r.text, /--More--/);
    }, needs('more'));

    it('vim takes Escape and a following O as two keys when they are two steps, and one call edits and saves', async (s) => {
      const file = path.join(s.home, 'notes.md');
      fs.writeFileSync(file, 'first\nlast\n');
      const r = await s.use('type_shell', { steps: [
        { text: 'vim notes.md\n', quietMs: 500 }, { text: 'GA!', keys: ['Escape'] }, { text: 'OAbove', keys: ['Escape'] }, { text: ':wq\n' },
      ] });
      assert.equal(fs.readFileSync(file, 'utf8'), 'first\nAbove\nlast!\n', r.text);
      assert.deepEqual([r.view, r.fullScreen, r.commands.map((c) => c.exitCode)], ['screen', false, [0]]);
    }, needs('vim'));

    // Invariant: a command typed right after an agent quit a program gives its own exit code, whatever keys quit it, and so do the ones after it.
    const VIM = { text: 'vim notes.md\n', quietMs: 500 };
    const READ_LINE = { text: "printf '\\033[?1049h'; read x; printf '\\033[?1049l'\n" };
    const READ_KEYS = { text: "printf '\\033[?1049h'; stty -icanon -echo -icrnl; dd bs=1 count=3 >/dev/null 2>&1; stty sane; printf '\\033[?1049l'\n" };
    for (const [how, bin, calls] of [
      ['vim with :qa!', 'vim', [[VIM], [{ text: ':qa!\n' }]]],
      ['vim with Escape and :wq in one call', 'vim', [[VIM, { text: 'ihello', keys: ['Escape'] }, { text: ':wq\n' }]]],
      ['vim with Escape and :wq in calls of their own', 'vim', [[VIM], [{ text: 'ihello' }], [{ keys: ['Escape'] }], [{ text: ':wq\n' }]]],
      ['a program with Enter', 'sh', [[READ_LINE], [{ keys: ['Enter'] }]]],
      ['a menu with an arrow and Enter', 'sh', [[READ_LINE], [{ keys: ['Down', 'Enter'] }]]],
      ['an editor with Ctrl+X, y and Enter', 'stty', [[READ_KEYS], [{ keys: ['Ctrl+X'] }, { text: 'y' }, { keys: ['Enter'] }]]],
    ]) {
      it(`commands typed right after an agent quit ${how} give their exit codes`, async (s) => {
        for (const steps of calls) await s.use('type_shell', { steps });
        assert.equal(s.session.fullScreen, false);
        for (const [steps, exitCode] of [[['(exit 3)\n'], 3], [['(exit 3)\n'], 3], [['(exit 4)', '\n'], 4], [['false\n'], 1]]) {
          const r = await s.use('type_shell', { steps: steps.map((text, i) => ({ text, ...(i === steps.length - 1 ? { quietMs: 10_000 } : {}) })) });
          assert.deepEqual([r.reason, r.untracked, r.commands.map((c) => c.exitCode)], ['command', null, [exitCode]], JSON.stringify(steps));
        }
      }, { ...needs(bin), still: true });
    }

    it('top, which never goes full-screen, gives its screen', async (s) => {
      const r = await s.use('type_shell', { text: 'top\n' });
      assert.deepEqual([r.view, r.fullScreen, r.running], ['screen', false, true]);
      assert.match(r.text, /^top - /m);
      assert.match(r.text, /PID/);
      await s.use('type_shell', { text: 'q' });
    }, needs('top'));
  });
}
