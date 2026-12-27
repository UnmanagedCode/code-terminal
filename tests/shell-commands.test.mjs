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
    // Invariant: an observer learns of every command the user ran, with its exit code and output, and of nothing else.
    it('the user\'s own commands are each reported as finished', async (s) => {
      const finished = [];
      s.session.onChange((what, c) => { if (what === 'finished') finished.push([c.exitCode, s.session.output.read(c.from, c.to).text]); });
      // Types as the user and returns the commands that finished up to the next prompt after `count` of them.
      const run = async (count, ...typed) => {
        const from = finished.length;
        for (const [text, shows] of typed) {
          const at = s.user(text);
          if (shows) await s.shows(shows, at);
        }
        await until(() => finished.length >= from + count && s.session.output.read(s.session.output.end - 4).text === 'PR> ', 10_000, `${count} commands, got ${JSON.stringify(finished.slice(from))}`);
        return finished.slice(from);
      };
      assert.deepEqual(await run(1, ['echo hi\r']), [[0, 'hi\n']]);
      assert.deepEqual(await run(1, ['false\r']), [[1, '']]);
      const [[code, output]] = await run(1, ['ls /no-such-dir\r']);
      assert.notEqual(code, 0);
      assert.match(output, /no-such-dir/);
      assert.equal((await run(1, [`${SLEEPER}\r`, '\non\n'], ['\x03']))[0][0], 130);
      assert.deepEqual(await run(1, ['for i in 1 2\rdo echo $i\rdone\r']), [[0, '1\n2\n']]);
      // The inner shell marks nothing, so the whole stay in it is one command.
      const nested = await run(1, ['PS1="in> " bash --norc\r', 'in> '], ['exit 7\r']);
      assert.deepEqual(nested.map(([c]) => c), [7]);
      const asked = await run(1, ['python3 -c \'print(input("ask" + "> "))\'\r', 'ask> '], ['abc\r']);
      assert.deepEqual(asked, [[0, 'ask> abc\nabc\n']]);
      assert.deepEqual(await run(1, ['echo a; false; echo b\r']), [[0, 'a\nb\n']]);
      const ahead = await run(3, ['echo on; sleep .5\r', '\non\n'], ['echo one\r'], ['echo two\r']);
      // The first command's output holds the echo of what was typed ahead of it.
      assert.deepEqual(ahead.map(([c]) => c), [0, 0, 0]);
      assert.match(ahead[0][1], /^on\n/);
      assert.match(ahead[1][1], /(^|\n)one\n$/);
      assert.match(ahead[2][1], /(^|\n)two\n$/);
      const before = finished.length;
      let at = s.user('\r');
      await s.prompt(at);
      at = s.user('\x03');
      await s.prompt(at);
      await run(1, ['echo last\r']);
      assert.equal(finished.length, before + 1, 'neither an empty line nor Ctrl+C at the prompt is a command');
    });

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

      // Invariant: a key pressed just before a prompt leaves the agent's next result uncertain, for SETTLE_MS after that prompt.
      it(`right after a command of the user's an agent is not tracked, and later it is${how}`, async (s) => {
        const at = s.user('echo users; (exit 8)\r');
        await s.prompt(at);
        assert.equal(s.session.userTyping, false);
        assert.deepEqual(await s.wait(s.agent('echo mine\r')), ['untracked', 'user-typed', []]);
        await s.shows('\nmine\n', at);
        await s.prompt(at);
        s.skip(SETTLE_MS + 1); // The clock counts in fractions, so the sum can fall just short.
        assert.deepEqual(await s.wait(s.agent('echo mine2\r')), one(0, 'mine2\n'));
      }, { ...slow, still: true });
    }

    // What the page was told, from its hello on: whether the user's typing keeps agents out.
    const heard = (s) => s.page.textOut().flatMap((m) => (m.type === 'hello' || m.type === 'userLine' ? [m.userLine ?? m.open] : []));

    // Invariant: whichever key was pressed at the prompt, agents are held without a gap until Enter or Ctrl+C brings the next mark.
    it('any key at the prompt holds agents until Enter or Ctrl+C', async (s) => {
      await until(() => heard(s).length > 0, 10_000, 'hello');
      for (const [what, keys] of [['a letter', ['x']], ['a letter, erased', ['x', '\x7f']], ['an arrow', ['\x1b[A']], ['Ctrl+L', ['\x0c']], ['a paste', ['\x1b[200~true\x1b[201~']]]) {
        for (const end of ['\r', '\x03']) {
          const told = heard(s).length;
          for (const key of keys) {
            const printed = s.raw.length;
            s.user(key);
            await until(() => s.raw.length > printed, 10_000, `the shell to react to ${what}`);
          }
          assert.equal(s.session.userTyping, true, what);
          const before = s.raw.length;
          s.user(end);
          await until(() => /;P;\d+;\d\x07[^]*PR> /.test(s.raw.slice(before)), 10_000, `the prompt after ${what}`);
          assert.equal(s.session.userTyping, false, what);
          assert.deepEqual(heard(s).slice(told), [true, false], what);
        }
      }
    });

    // Invariant: Enter alone frees nothing when the shell prints no mark, however long ago it was; Ctrl+C there does.
    it('inside a quote or block the user left open agents stay held, and Ctrl+C frees them', async (s) => {
      for (const line of ['echo "abc', 'for i in 1 2']) {
        const at = s.user(`${line}\r`);
        await s.shows(`${line}\n`, at);
        s.skip(3_600_000);
        assert.equal(s.session.userTyping, true, line);
        const ended = s.user('\x03');
        await s.prompt(ended);
        assert.equal(s.session.userTyping, false, line);
      }
    });

    // Invariant: keys pressed inside a program hold nobody back, during it or after.
    it('keys pressed inside a program the user started do not hold agents', async (s) => {
      const at = s.user("sh -c 'echo on; read x; read y'\r");
      await s.shows('\non\n', at);
      const told = heard(s).length;
      s.user('y');
      assert.equal(s.session.userTyping, false);
      s.agent('\r');
      s.user('z\r');
      await s.prompt(at);
      assert.equal(s.session.userTyping, false);
      assert.deepEqual(heard(s).slice(told), []);
    });

    // Invariant: the page hears the hold start and end once each, the end by the shell's mark; what an agent types changes neither.
    it('the page hears the hold start and end once each, and an agent\'s command after it is its own', async (s) => {
      await until(() => heard(s).length > 0, 10_000, 'hello');
      const at = s.user('echo us');
      s.user('ers; (exit 8)');
      s.user('\r');
      assert.deepEqual(heard(s), [false, true]);
      await s.shows('\nusers\n', at);
      await s.prompt(at);
      assert.deepEqual(heard(s), [false, true, false]);
      s.skip(SETTLE_MS);
      assert.deepEqual(await s.wait(s.agent('echo mine; (exit 3)\r')), one(3, 'mine\n'));
      assert.deepEqual(heard(s), [false, true, false]);
    });
  });
}
