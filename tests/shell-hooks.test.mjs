// The shell integration next to the user's own prompt hooks and options: real
// bash and zsh on a pty, compared with the same shell without the integration.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import xtermHeadless from '@xterm/headless';
import { cellsOf, until } from './helpers.mjs';
import { PtySocket, SHELLS, launchOf, makeHome, openShell, promptRc, shellEnv, skipWithout } from './realShells.mjs';

const LINES = ['true', '(exit 5)', 'printf abc', 'echo out; false', '', 'fi', 'echo "a b" | cat'];
const PROMPT_END = 'PR> ';

// What a terminal shows after `lines` were typed one by one, and the raw output.
async function screenOf(launch, lines = LINES) {
  const term = new xtermHeadless.Terminal({ cols: 80, rows: 24, scrollback: 500, allowProposedApi: true });
  const socket = new PtySocket(launch);
  let raw = '';
  socket.on('message', (d, isBinary) => { if (isBinary) { raw += d.toString('utf8'); term.write(d); } });
  const flushed = () => new Promise((r) => { term.write('', r); });
  const atPrompt = async () => {
    await flushed();
    const b = term.buffer.active;
    return b.getLine(b.baseY + b.cursorY).translateToString(false, 0, b.cursorX).endsWith(PROMPT_END) && b.baseY + b.cursorY;
  };
  try {
    let row = await until(async () => { const y = await atPrompt(); return y !== false && { y }; }, 10_000, 'the first prompt');
    for (const line of lines) {
      socket.send(Buffer.from(`${line}\r`), {});
      const last = row.y;
      row = await until(async () => { const y = await atPrompt(); return y !== false && y > last && { y }; }, 10_000, `a prompt after ${line}: ${JSON.stringify(raw.slice(-300))}`);
    }
    return { cells: cellsOf(term), raw };
  } finally { socket.close(); }
}

const MARKS = /\x1b\]7717;\d+;([^\x07]*)\x07/g;
const marksIn = (raw) => [...raw.matchAll(MARKS)].map((m) => m[1]);

const PLAIN = {
  bash: (home) => ({ argv: [SHELLS.bash.path, '--rcfile', path.join(home, '.profile'), '-i'], env: shellEnv(home) }),
  zsh: (home) => ({ argv: [SHELLS.zsh.path, '-l'], env: shellEnv(home) }),
};

// The user's startup file, per shell. Each hook prints the status it sees.
const HOOKS = {
  bash: {
    'a prompt with the status': "PS1='[$?]PR> '",
    'a PROMPT_COMMAND string': `PS1='PR> '; PROMPT_COMMAND='printf "<%s>" "$?"'`,
    'a PROMPT_COMMAND array': `PS1='[$?]PR> '; PROMPT_COMMAND=('printf "<a%s>" "$?"' 'printf "<b>"')`,
    'an exported PROMPT_COMMAND': `PS1='PR> '; export PROMPT_COMMAND='printf "<%s>" "$?"'`,
    'a PS0 of their own': "PS1='PR> '; PS0='[ps0]'",
    'nounset and noglob': "PS1='[$?]PR> '; set -uf",
  },
  zsh: {
    'a prompt with the status': "PS1='[%?]PR> '",
    'precmd and preexec': `PS1='PR> '; precmd() { print -n "<$?>"; }; preexec() { print "<run $1>"; }`,
    'precmd_functions and preexec_functions': `PS1='PR> '; p() { print -n "<$?>"; }; q() { print "<run $1>"; }; precmd_functions=(p); preexec_functions=(q)`,
    'an end-of-line mark of their own': "PS1='PR> '; PROMPT_EOL_MARK='%B<no newline>%b'",
    'no end-of-line mark': "PS1='PR> '; unsetopt prompt_sp",
    'nounset, ksh_arrays and noglob': "PS1='[%?]PR> '; setopt nounset ksh_arrays noglob",
  },
};

for (const name of Object.keys(SHELLS)) {
  const rcFile = name === 'bash' ? '.profile' : '.zshrc';
  describe(name, { skip: skipWithout(name), concurrency: 6, timeout: 60_000 }, () => {
    for (const [what, rc] of Object.entries(HOOKS[name])) {
      // Invariant: marks are invisible, and hooks run and see `$?` as they do without them.
      test(`${name}: with ${what}, the terminal shows what it shows without the integration`, async () => {
        const home = makeHome(name, { [rcFile]: `${rc}\n` });
        const [plain, marked] = await Promise.all([screenOf(PLAIN[name](home)), screenOf(launchOf(SHELLS[name].path, home))]);
        assert.deepEqual(marked.cells, plain.cells);
        assert.deepEqual(marksIn(plain.raw), []);
        const seen = marksIn(marked.raw).filter((m) => m !== 'E').map((m) => m.replace(/;[01]$/, ''));
        // One start and one status per command; the empty line and the syntax error only a status, which zsh leaves as it was.
        const syntaxError = name === 'bash' ? 'P;2' : 'P;1';
        assert.deepEqual(seen, ['P;0', 'C', 'P;0', 'C', 'P;5', 'C', 'P;0', 'C', 'P;1', 'P;1', syntaxError, 'C', 'P;0']);
      });
    }

    if (name === 'zsh') {
      test('zsh: with xtrace turned on, the trace holds only the user\'s commands', async () => {
        const home = makeHome(name, promptRc(name, "PS4='+'\n"));
        const lines = ['setopt xtrace', ...LINES];
        const [plain, marked] = await Promise.all([screenOf(PLAIN.zsh(home), lines), screenOf(launchOf(SHELLS.zsh.path, home), lines)]);
        assert.deepEqual(marked.cells, plain.cells);
      });
    }

    const it = (what, rc, fn, extra) => test(`${name}: ${what}`, async () => {
      const s = await openShell(name, { home: makeHome(name, promptRc(name, `${rc}\n`)), extra });
      try { await fn(s); } finally { s.close(); }
    });
    const result = async (s, line) => (await s.wait(s.agent(`${line}\r`)))[2];

    // Invariant: the hook neither changes the user's options nor breaks under them.
    for (const options of name === 'bash' ? ['set -eu', 'set -ux', 'set -a', 'set -f; shopt -s extglob'] : ['setopt nounset', 'setopt ksh_arrays sh_word_split', 'setopt allexport', 'setopt no_prompt_subst no_prompt_percent']) {
      it(`marks and options survive ${options}`, options, async (s) => {
        const show = name === 'bash' ? 'echo "$-"; shopt -s; shopt -so' : 'setopt';
        const [[code, before]] = await result(s, show);
        assert.equal(code, 0);
        assert.deepEqual((await result(s, 'echo x; true')).map((c) => c[0]), [0]);
        assert.deepEqual((await result(s, '(exit 4) || (exit 0)')).map((c) => c[0]), [0]);
        assert.equal((await result(s, show))[0][1], before);
        assert.doesNotMatch(s.session.output.read(0).text, /unbound|not set|not found|bad |error/i);
      });
    }

    // Invariant: the mark tells whether a typed line waits. The command ends only once the terminal has echoed that line.
    it('the prompt mark tells whether input is waiting', '', async (s) => {
      const from = s.raw.length;
      const at = s.agent('echo on; until [ -e go ]; do sleep .01; done\r');
      await s.shows('\non\n', at);
      const second = s.agent('echo two\r');
      await s.shows('echo two\n', second);
      fs.writeFileSync(path.join(s.home, 'go'), '');
      const marks = () => marksIn(s.raw.slice(from)).filter((m) => m !== 'E');
      await until(() => marks().length >= 4, 10_000, 'the second prompt');
      assert.deepEqual(marks(), ['C', 'P;0;1', 'C', 'P;0;0']);
    });

    // Invariant: a nested shell leaves the marks to the outer one, prints no errors, and the outer goes on.
    const nested = name === 'bash'
      ? { 'an exported PROMPT_COMMAND': 'export PROMPT_COMMAND', 'set -a, which exports the start mark too': 'set -a', plain: '' }
      : { plain: '', allexport: 'setopt allexport' };
    for (const [what, rc] of Object.entries(nested)) {
      it(`a nested ${name} is one command (${what})`, rc, async (s) => {
        const at = s.agent(`PS1='in> ' ${SHELLS[name].path} ${name === 'bash' ? '--norc' : '-f'}\r`);
        await s.shows('\nin> ', at);
        const from = s.raw.length;
        for (const line of ['echo in-$((1+1))', '(exit 3)', 'echo in-$((2+1))']) {
          const since = s.agent(`${line}\r`);
          await s.shows('in> ', since + line.length);
        }
        await s.shows('in-3', at);
        assert.deepEqual(marksIn(s.raw.slice(from)).filter((m) => m.startsWith('P')), []);
        assert.doesNotMatch(s.session.output.read(at).text, /not found|error/i);
        s.agent('exit 6\r');
        const [reason, , commands] = await s.wait(at);
        assert.deepEqual([reason, commands.map((c) => c[0])], ['command', [6]]);
      });
    }

    if (name === 'bash') {
      // Invariant: the prompt hook never fails by itself, so only the user's own failures end the shell or reach their trap.
      it('set -e at the prompt ends the shell only for what it ends without the integration', '', async (s) => {
        await result(s, 'set -e');
        for (const [line, code] of [['! true', 1], ['(exit 3) && true', 3], ['echo alive', 0]]) {
          const [reason, , commands] = await s.wait(s.agent(`${line}\r`));
          assert.deepEqual([reason, commands.map((c) => c[0])], ['command', [code]], line);
        }
        assert.deepEqual(await s.wait(s.agent('false\r')), ['exit', null, []]);
        assert.equal(s.session.state.code, 1);
      });
      for (const errtrace of ['', 'set -E; ']) {
        it(`an ERR trap runs once per failing command (${errtrace || 'default'})`, `${errtrace}trap 'echo "$BASH_COMMAND" >>"$HOME/failed"' ERR`, async (s) => {
          for (const [line, code] of [['false', 1], ['(exit 3)', 3], ['(exit 4) && true', 4], ['true', 0]]) assert.deepEqual((await result(s, line)).map((c) => c[0]), [code], line);
          await s.prompt();
          assert.equal(fs.readFileSync(path.join(s.home, 'failed'), 'utf8').split('\n').filter((l) => l !== '').join(), 'false,( exit 3 )');
        });
      }

      // Invariant: under set -x only the user's own commands and hooks are traced, and their hooks keep stderr.
      it('set -x traces nothing of the integration', `PROMPT_COMMAND='echo hook-out; echo hook-err >&2'`, async (s) => {
        const at = s.agent('set -x\r');
        await s.wait(at);
        assert.deepEqual(await result(s, 'echo a; (exit 4)'), [[4, '+ echo a\na\n+ exit 4\n']]);
        const next = s.agent('true\r');
        await s.wait(next);
        await s.prompt(next);
        const { text } = s.session.output.read(at);
        assert.doesNotMatch(text, /code_terminal|history|case|BASHPID/);
        assert.deepEqual([...new Set(text.match(/^\++ .*$/gm))].sort(), ['+ echo a', '+ exit 4', '+ true', '++ echo hook-err', '++ echo hook-out']);
        assert.match(text, /^hook-err$/m);
      });

      it('a DEBUG trap sees the user\'s commands as before', 'trap \'echo "$BASH_COMMAND" >>"$HOME/trapped"\' DEBUG', async (s) => {
        assert.deepEqual(await result(s, 'echo one'), [[0, 'one\n']]);
        assert.deepEqual(await result(s, '(exit 2)'), [[2, '']]);
        assert.deepEqual(await result(s, 'echo two'), [[0, 'two\n']]);
        const trapped = fs.readFileSync(path.join(s.home, 'trapped'), 'utf8').split('\n');
        assert.deepEqual(trapped.filter((l) => l.startsWith('echo ')), ['echo one', 'echo two']);
      });
    }

    if (name === 'bash') {
      // Invariant: the first command after a typed one, or after an empty Enter, is one PROMPT_COMMAND starts with. Prompt themes tell by it.
      const trap = 'trap \'case $PROMPT_COMMAND in "$BASH_COMMAND"*) echo prompt;; *) echo "$BASH_COMMAND";; esac >>"$HOME/trapped"\' DEBUG';
      it('a DEBUG trap can tell our hook from a typed command', trap, async (s) => {
        const file = path.join(s.home, 'trapped');
        const firstOf = async (line, n) => {
          const from = fs.readFileSync(file, 'utf8').length;
          await result(s, line);
          return fs.readFileSync(file, 'utf8').slice(from).split('\n').slice(0, n);
        };
        assert.deepEqual(await firstOf('echo one', 2), ['echo one', 'prompt']);
        await s.prompt();
        assert.deepEqual(await firstOf('', 1), ['prompt']);
      });
    }

    it('a startup file that prints or reads marks of another shell does not take over', `printf '\\033]7717;1;C\\007'`, async (s) => {
      assert.deepEqual(await result(s, "printf '\\033]7717;1;P;9;0\\007'; (exit 2)"), [[2, '']]);
    });

    // Optional: a bash from before 4.4, which has no PS0.
    if (name === 'bash') {
      const old = process.env.TEST_OLD_BASH;
      test('an old bash says it cannot report commands, and still shares history', { skip: old ? false : 'set TEST_OLD_BASH to a bash before 4.4' }, async () => {
        const home = makeHome('bash', promptRc('bash'));
        const [a, b] = [await openShell('bash', { home, shell: old }), await openShell('bash', { home, shell: old })];
        try {
          const at = a.agent('echo old-$((1+1))\r');
          await a.shows('\nold-2\n', at);
          await a.prompt(at);
          assert.deepEqual(await a.wait(at), ['untracked', 'unsupported', []]);
          const next = b.agent('true\r');
          await b.prompt(next);
          const listed = b.agent('history\r');
          await b.shows('echo old-$((1+1))', listed);
          assert.deepEqual(marksIn(a.raw), ['U']);
        } finally { a.close(); b.close(); }
      });
    }
  });
}
