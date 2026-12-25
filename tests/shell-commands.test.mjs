// Command completion end to end below cc: real bash and zsh on a pty, with the
// shipped integration, in the real `Session`.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { SETTLE_MS } from '../lib/commandTracker.js';
import { until } from './helpers.mjs';
import { SHELLS, makeHome, openShell, promptRc, skipWithout } from './realShells.mjs';

// A program that prints `on` once it runs. bash itself can lose a Ctrl+C that
// comes between two commands of a line, so the shell must not print the sign to press it.
const SLEEPER = "sh -c 'echo on; exec sleep 60'";
// Shell code that waits until the test removes `file` from the home directory.
const waitWhile = (file) => `while [ -e ~/${file} ]; do sleep .01; done`;

for (const name of Object.keys(SHELLS)) {
  const it = (what, fn, opts = {}) => test(`${name}: ${what}`, async () => {
    const s = await openShell(name, opts);
    try { await fn(s); } finally { s.close(); }
  });
  const one = (exitCode, output) => ['command', null, [[exitCode, output]]];

  describe(name, { skip: skipWithout(name), concurrency: 6, timeout: 60_000 }, () => {
    it('one line gives its exit code and output', async (s) => {
      for (const [line, exitCode, output] of [
        ['true', 0, ''], ['printf abc', 0, 'abc'], ['echo out; (exit 7)', 7, 'out\n'], ['false | true', 0, ''], ['true | (exit 3)', 3, ''],
        ["sh -c 'kill -TERM $$'", 143, null], ['exec 3>&1', 0, ''], ['cd /; pwd', 0, '/\n'],
      ]) {
        const [reason, untracked, commands] = await s.wait(s.agent(`${line}\r`));
        assert.deepEqual([reason, untracked, commands.length, commands[0][0]], ['command', null, 1, exitCode], line);
        // The shell reports the signal in words of its own.
        if (output === null) assert.match(commands[0][1], /terminated/i);
        else assert.equal(commands[0][1], output, line);
      }
    });

    it('a multi-line command is one command, several commands are one each', async (s) => {
      assert.deepEqual(await s.wait(s.agent('for i in 1 2\rdo echo $i\rdone\r')), one(0, '1\n2\n'));
      assert.deepEqual(await s.wait(s.agent('cat <<X\ra\rb\rX\r')), one(0, 'a\nb\n'));
      assert.deepEqual(await s.wait(s.agent('echo a\rfalse\recho c\r')), ['command', null, [[0, 'a\n'], [1, ''], [0, 'c\n']]]);
    });

    it('a line that ran nothing has exit code null, with what the screen got', async (s) => {
      const status = async (text) => {
        const [reason, , commands] = await s.wait(s.agent(text));
        assert.deepEqual([reason, commands.length, commands[0][0]], ['command', 1, null], JSON.stringify(text));
        return commands[0][1];
      };
      await s.wait(s.agent('(exit 9)\r'));
      await status('\r');
      const out = await status('fi\r');
      assert.match(out, /PR> /);
      assert.match(out, /error near.*fi/);
    });

    it('Ctrl+C ends a command with 130, and Ctrl+Z with 148', async (s) => {
      const a = s.agent(`${SLEEPER}\r`);
      await s.shows('\non\n', a);
      s.agent('\x03');
      const [reason, , [[code]]] = await s.wait(a);
      assert.deepEqual([reason, code], ['command', 130]);
      await s.prompt(a);
      const b = s.agent(`${SLEEPER}\r`);
      await s.shows('\non\n', b);
      s.agent('\x1a');
      assert.equal((await s.wait(b))[2][0][0], 148);
    });

    it('a background command finishes at once', async (s) => {
      const [reason, , [[code]]] = await s.wait(s.agent('sleep 60 &\r'));
      assert.deepEqual([reason, code], ['command', 0]);
    });

    it('a command that finished before the wait is returned', async (s) => {
      const at = s.agent('echo x; (exit 4)\r');
      await s.prompt(at + 1);
      s.agent('echo later\r');
      assert.deepEqual(await s.wait(at), one(4, 'x\n'));
    });

    it('commands sent one right after the other\'s end are all tracked', async (s) => {
      for (let i = 0; i < 15; i++) assert.deepEqual(await s.wait(s.agent(`echo ${i}\r`)), one(0, `${i}\n`));
    });

    it('input typed before the first prompt is tracked', async (s) => {
      assert.deepEqual(await s.wait(s.agent('echo early\r')), one(0, 'early\n'));
    }, { ready: false });

    it('exit and exec end with the shell', async (s) => {
      assert.deepEqual(await s.wait(s.agent('exit 3\r')), ['exit', null, []]);
      assert.deepEqual(s.session.state, { kind: 'exited', code: 3, signal: null });
    });
    it('exec of a command ends with that command', async (s) => {
      assert.deepEqual(await s.wait(s.agent("exec sh -c 'exit 5'\r")), ['exit', null, []]);
      assert.equal(s.session.state.code, 5);
    });
    it('exec of another shell leaves a program running', async (s) => {
      const at = s.agent('PS1="in> " exec sh\r');
      await s.shows('\nin> ', at);
      assert.deepEqual(await s.wait(at, { timeoutMs: 50 }), ['timeout', null, []]);
      assert.deepEqual(await s.wait(s.agent('echo x\r')), ['untracked', 'program-running', []]);
    });

    it('input into sh and a REPL is program-running, and the program is still a command', async (s) => {
      for (const [start, prompt, input, end] of [['PS1="in> " sh', 'in> ', 'echo in-$((1+1))\r', 'exit 6\r'], ['python3 -q', '>>> ', 'print("in-" + str(1+1))\r', 'exit(6)\r']]) {
        const at = s.agent(`${start}\r`);
        await s.shows(prompt, at + start.length);
        const inner = s.agent(input);
        assert.deepEqual(await s.wait(inner), ['untracked', 'program-running', []], start);
        await s.shows('in-2', inner);
        s.agent(end);
        const [reason, , commands] = await s.wait(at);
        assert.deepEqual([reason, commands.length, commands[0][0]], ['command', 1, 6], start);
        await s.prompt(at);
      }
    });

    it('an open quote is not-started after a while; Ctrl+C then clears it', async (s) => {
      const at = s.agent('echo "abc\r');
      await s.shows('abc\n', at);
      s.skip(10_000);
      assert.deepEqual(await s.wait(at), ['untracked', 'not-started', []]);
      s.agent('\x03');
      await s.prompt(at);
      const [reason, , [[code]]] = await s.wait(at);
      assert.deepEqual([reason, code], ['command', null]);
      assert.deepEqual(await s.wait(s.agent('echo ok\r')), one(0, 'ok\n'));
    });

    // Invariant: the shell reports a line typed ahead as waiting, also when a program that read single keys left it, and the next command never gets its result.
    for (const [what, program] of [['a program', `echo on; ${waitWhile('busy')}`], ['a program that reads single keys', `stty -icanon; echo on; ${waitWhile('busy')}; stty sane`]]) {
      test(`${name}: a line typed ahead of ${what} is not the next command`, async () => {
        // A hook after the shell's own holds the prompt between its mark and the waiting line.
        const hook = waitWhile('held');
        const s = await openShell(name, { home: makeHome(name, promptRc(name, name === 'bash' ? `PROMPT_COMMAND='${hook}'\n` : `precmd_functions=(hold)\nhold() { ${hook} }\n`)), still: true });
        const [busy, held] = ['busy', 'held'].map((file) => path.join(s.home, file));
        try {
          fs.writeFileSync(busy, '');
          const at = s.agent(`${program}\r`);
          await s.shows('\non\n', at);
          fs.writeFileSync(held, '');
          const ahead = s.agent('(exit 5)\r');
          await s.shows('(exit 5)\n', ahead); // The terminal's echo: the line has arrived.
          const before = s.raw.length;
          fs.rmSync(busy);
          await until(() => /;P;\d+;\d\x07/.test(s.raw.slice(before)), 10_000, 'the prompt mark');
          const next = s.agent('(exit 7)\r');
          fs.rmSync(held);
          assert.deepEqual(await s.wait(next), ['untracked', 'other-input', []]);
          assert.deepEqual((await s.wait(ahead))[2], []);
          assert.deepEqual((await s.wait(at))[2].map((c) => c[0]), [0]);
          await until(() => /;P;7;0\x07[^]*PR> /.test(s.raw.slice(before)), 10_000, 'the prompt after both');
          assert.deepEqual(await s.wait(s.agent('(exit 8)\r')), one(8, ''));
        } finally { s.close(); }
      });
    }

    // bash prints no mark for it, zsh a prompt mark.
    it('a failed history expansion ran nothing', async (s) => {
      const at = s.agent('echo "x!yy"\r');
      await s.shows('event not found', at);
      await s.prompt(at);
      s.skip(10_000);
      const [reason, untracked, commands] = await s.wait(at);
      if (name === 'bash') assert.deepEqual([reason, untracked, commands], ['untracked', 'not-started', []]);
      else assert.deepEqual([reason, commands.map((c) => c[0])], ['command', [null]]);
    });

    it('a full-screen program is full-screen, and its result comes after it', async (s) => {
      const at = s.agent("printf '\\033[?1049h'; read x; printf '\\033[?1049l'\r");
      assert.deepEqual(await s.wait(at), ['untracked', 'full-screen', []]);
      s.agent('\r');
      await s.prompt(at);
      const [reason, , [[code]]] = await s.wait(at);
      assert.deepEqual([reason, code], ['command', 0]);
    });

    for (const lag of [0, 150]) {
      const slow = { lag };
      const how = lag ? `, with ${lag} ms each way` : '';
      it(`what the user types ahead is never the agent's${how}`, async (s) => {
        const at = s.agent('echo on; sleep .5; echo mine\r');
        await s.shows('\non\n', at);
        s.user('echo users\r');
        const [reason, , commands] = await s.wait(at);
        assert.deepEqual([reason, commands.length, commands[0][0]], ['command', 1, 0]);
        assert.match(commands[0][1], /^on\n(.*\n)*mine\n$/);
        await s.shows('\nusers\n', at);

        await s.prompt(at);
        s.skip(SETTLE_MS);
        const two = s.agent('echo on; sleep .5; echo one\recho two\r');
        await s.shows('\non\n', two);
        s.user('echo users\r');
        const r = await s.wait(two);
        assert.deepEqual([r[0], r[1], r[2].length], ['untracked', 'user-typed', 1]);
      }, slow);

      it(`the user's Ctrl+C ends the agent's command, and what follows is not told apart${how}`, async (s) => {
        const at = s.agent(`${SLEEPER}\recho two\r`);
        await s.shows('\non\n', at);
        s.user('\x03');
        const [reason, untracked, commands] = await s.wait(at);
        assert.deepEqual([reason, untracked, commands.map((c) => c[0])], ['untracked', 'user-typed', [130]]);
      }, slow);

      it(`right after a command of the user's an agent is not tracked, and later it is${how}`, async (s) => {
        const at = s.user('echo users; (exit 8)\r');
        assert.deepEqual(await s.wait(s.agent('echo mine\r')), ['untracked', 'user-typed', []]);
        await s.shows('\nmine\n', at);
        await s.prompt(at);
        s.skip(SETTLE_MS);
        assert.deepEqual(await s.wait(s.agent('echo mine2\r')), one(0, 'mine2\n'));
      }, slow);
    }

    // Invariant: each input of the user's reaches both the page, as a change of the
    // unfinished line, and the tracker; what an agent types changes no line and is still answered.
    it('the page hears the user\'s line open and close, and an agent\'s command after it is its own', async (s) => {
      const heard = () => s.page.textOut().flatMap((m) => (m.type === 'hello' || m.type === 'userLine' ? [m.userLine ?? m.open] : []));
      await until(() => heard().length > 0, 10_000, 'hello');
      assert.deepEqual(heard(), [false]);
      const at = s.user('echo us');
      assert.deepEqual(heard(), [false, true]);
      s.user('ers; (exit 8)');
      assert.deepEqual(heard(), [false, true]);
      s.user('\r');
      assert.deepEqual(heard(), [false, true, false]);
      assert.deepEqual(await s.wait(s.agent('echo soon\r')), ['untracked', 'user-typed', []]);
      await s.shows('\nusers\n', at);
      await s.shows('\nsoon\n', at);
      await s.prompt(at);
      s.skip(SETTLE_MS);
      assert.deepEqual(await s.wait(s.agent('echo mine; (exit 3)\r')), one(3, 'mine\n'));
      assert.deepEqual(heard(), [false, true, false]);
    });

    it('inside a block the user left open an agent is not tracked, however long ago', async (s) => {
      const at = s.user('for i in 1 2\r');
      await s.shows('for i in 1 2\n', at);
      s.skip(3_600_000);
      assert.deepEqual(await s.wait(s.agent('do echo $i; done\r')), ['untracked', 'user-typed', []]);
      await s.shows('\n2\n', at);
    });

    it('a user\'s unfinished line typed ahead of a prompt keeps an agent untracked', async (s) => {
      const at = s.user('echo on; sleep .3\r');
      await s.shows('\non\n', at);
      s.user('echo "users\r');
      await s.shows('users\n', at);
      await s.shows('PR> ', at + 20);
      s.skip(3_600_000);
      const [reason, untracked, commands] = await s.wait(s.agent('"\r'));
      assert.deepEqual([reason, commands], ['untracked', []]);
      assert.match(untracked, /^(user-typed|other-input)$/);
    });
  });
}
