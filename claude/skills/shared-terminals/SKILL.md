---
name: shared-terminals
description: Share a terminal with the user through Code Terminal's shell tools (code-terminal__open_shell, …). Use when a command needs the user to type (a sudo or SSH password, a login, a one-time code, "a terminal is required" from Bash), when you both work in one SSH session, REPL or full-screen program or watch one process, or when they ask you to look at or help in their terminal. Not for commands you can run alone with Bash.
---

# Sharing a terminal with the user

Before `open_shell`, check `list_shells`: a shell from an earlier session may still hold the server or login you need.

## Point with a link
Whenever you send the user to a shell (you opened it, they must type, you want it shared), give its `link` as a markdown link, copied exactly: `[▶ Open the deploy shell](<link>)`.

## Handing over and back
1. Run the command that needs them yourself, so they only answer its prompt.
2. Say what it asks and what to type. One-time codes and tokens are typed there too, never sent in chat.
3. Wait. For a command that ends (`sudo`, a login tool): `command: true`; the result is still yours after they type into it. For `ssh`: see Waiting. Not `quietMs`: a shell is quiet while they think.
4. Still not done after a wait or two: end your turn and ask them to reply when done. The same wait gets the result then.
5. Afterwards `read_shell` before typing: they may have changed directory or left a program running.

A private shell is shared by the switch in its pane header: ask for **Agents can read** to look, **Agents can type** to act. If you cannot tell which private shell they mean, link each and ask.

No wait watches for them sharing a shell or finishing their unfinished line: ask them to tell you.

## Waiting
- Something that stays running (a server or watcher you start, an `ssh` login): `text` for a line that shows it is up (for `ssh`, one only the far side prints) or that it failed, plus `command: true`, so an early exit ends the wait too.
- Longer than one call allows: call again with the same `since`, the position `type_shell` returned, not the one the wait returned.
- Inside SSH or a nested shell: `text` of the next prompt. A REPL may redraw its prompt while it echoes your line, so there wait for `text` only the result holds, or `quietMs`.

Type the next command only after the last one has finished, which neither a timeout nor `quiet` shows. After Ctrl+C, first wait with `quietMs: 2000`.

After `untracked: full-screen`, once the program has quit, the same wait returns the result.

## Closing
Close a shell you did not open yourself only if the user agrees: an agent-opened one may be another session's.
