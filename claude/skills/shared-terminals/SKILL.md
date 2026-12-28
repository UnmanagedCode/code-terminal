---
name: shared-terminals
description: Share a terminal with the user through Code Terminal's shell tools (code-terminal__open_shell, …). Use when a command needs the user to type (a sudo or SSH password, a login, a one-time code, "a terminal is required" from Bash), when you both work in one SSH session, REPL or full-screen program or watch one process, or when they ask you to look at or help in their terminal. Not for commands you can run alone with Bash.
---

# Sharing a terminal with the user

Before `open_shell`, check `list_shells`: a shell from an earlier session may still hold the server or login you need.

## Point with a link
Whenever you send the user to a shell (you opened it, they must type, you want it shared), give its `link` as a markdown link, copied exactly: `[▶ Open the deploy shell](<link>)`.

## Handing over and back
1. Run the command that needs them yourself, so they only answer its prompt. Type nothing after it in the same call: it would land in the prompt meant for them.
2. Say what it asks and what to type. One-time codes and tokens are typed there too, never sent in chat.
3. `wait_shell`, and type nothing meanwhile: inside a program your text lands in what they are typing. For a command that ends (`sudo`, a login tool): `command: true`; the result is still yours after they type into it. For `ssh`: see Waiting. Not `quietMs`: a shell is quiet while they think.
4. Still not done after a wait or two: `observe_shell`, then the same `wait_shell` once more with `timeoutMs: 1000`, since a command that finished before you observed is not reported. If that times out, end your turn: you are woken when the command finishes, or with `wake: "output"` when an `ssh` login prints more.
5. Afterwards `read_shell` before typing: they may have changed directory or left a program running.

A private shell is shared by the switch in its pane header: ask for **Agents can read** to look, **Agents can type** to act. If you cannot tell which private shell they mean, link each and ask.

Nothing tells you that they shared a private shell: ask them to say so.

## Waiting
- Something that stays running (a server or watcher you start, an `ssh` login): `text` for a line that shows it is up (for `ssh`, one only the far side prints) or that it failed, plus `command: true`, so an early exit ends the wait too.
- Longer than one call allows: call again with the same `since`, the one `type_shell` returned.
- Inside SSH or a nested shell: `text` of the next prompt. A REPL may redraw its prompt while it echoes your line, so there wait for `text` only the result holds, or `quietMs`.

Type the next command only after the last one has finished, which neither a timeout nor `quiet` shows.

After `untracked: full-screen`, once the program has quit, the same wait returns the result.

## From run_code
Script the shell with `run_code` when you know the keys but must repeat or branch on what it shows, or need only a few lines of it. Results are JSON, with `text` uncut. A fixed sequence needs only `steps`. Use direct calls when you must read the screen to choose the next step, or when the user has to type.

Page on through the log open in `more`, to the next page with an error:
```js
const shell = '3f9a1c07';
let r;
for (let page = 0; page < 40; page++) {
  r = await cc.code_terminal.type_shell({ shell, text: ' ', quietMs: 150 });
  if (r.text.includes('ERROR') || !r.text.includes('--More--')) break;
}
return r.text.split('\n').filter((line) => line.includes('ERROR'));
```

## Observing
Stop observing (`stop: true`) once you no longer need the shell.

A full read buffer, or more output than a message shows, is read in pieces with `run_code`, as in this search:
```js
const shell = '3f9a1c07';
let since = 10420;
let end;
let rest = '';
const hits = [];
do {
  const r = await cc.code_terminal.read_shell({ shell, since, until: since + 1_000_000 });
  end ??= r.end;
  const lines = (rest + r.text).split('\n');
  rest = lines.pop();
  hits.push(...lines.filter((line) => line.includes('ERROR')));
  since = r.position;
} while (since < end);
return { since, rest, hits: hits.slice(-50) };
```

## Closing
Close a shell you did not open yourself only if the user agrees: an agent-opened one may be another session's.
