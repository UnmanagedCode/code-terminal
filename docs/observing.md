# Observing a shell

> See also: [agent shells](agent-shells.md) · [features](features.md#who-observes-a-shell) · [protocol](protocol.md#what-the-backend-sends-cc) · [architecture](architecture.md)

A cc session that observes a shell is sent a message when something happens there, so it can end its turn instead of waiting. The message says what happened and at which [positions](agent-shells.md#positions); the session reads the output with `read_shell`. Observing is the tool `observe_shell` (`lib/tools.js`); the registry is `lib/observers.js`.

- **Needs** the access level `read`, and the caller's [scope](agent-shells.md#scope). One observation per cc session and shell: calling again changes the choice and keeps what was read and told.
- **Needs a cc** whose `send_prompt` accepts `plugin`. An older cc refuses every message; the backend logs it and retries.
- Observations live in memory: a plugin restart loses them.

## What is chosen

| `wake` | News is due when | For |
|---|---|---|
| `commands` | a command finished at the shell's prompt, whoever typed it | ordinary command lines; needs a shell that [reports commands](agent-shells.md#command-completion) |
| `output` | new output, then `quietMs` of silence (`QUIET_DEFAULT_MS` when omitted), or `BUSY_REPORT_MS` since the first untold output | SSH, a REPL, a program that keeps running |

- After the observer's own `type_shell` or `wait_shell` ended with `command`, output within `QUIET_SETTLED_MS` is the shell's next prompt and does not wake it. It is named in the next message.
- Echo is output: with `output`, a user who stops halfway through a line can wake the observer.
- Changing `wake` to `output` can wake the observer at once with output it was not told about, the prompt included.

## Consumed and told

Each observation holds two sets of positions, starting at the end of the output when it registers. `told` stops repeats; `read` frees the buffer. Only the observer's own calls consume, and one observer's reads never touch another's.

| Event | `read` gains | `told` gains |
|---|---|---|
| News delivered | nothing | everything up to where the news ends |
| `read_shell` `consume`, output | what was returned (a text view: the tail shown) | the whole range |
| `read_shell` `consume`, uncut screen of a full-screen program | from where its program went full-screen to `position` | the same |
| `read_shell`, screen without a full-screen program | nothing: a screen cannot be mapped to positions | nothing |
| `read_shell` `peek` | nothing | what `consume` would |
| `read_shell` `skip` | everything up to `until` or now | the same |
| Own `type_shell` / `wait_shell` | as `read_shell` `consume`; for `type_shell`, also everything from where its first input was sent | from where its output starts to `position`; for a screen, from where its program went full-screen |
| Buffer-full notice | nothing | nothing |

- **A tool's answer counts** only while the turn that asked for it goes on, since cc does not hang up on the call of a turn it interrupted. When the answer is ready, cc must list the caller as `turn`, not `interrupting`, with the same `turnEndSeq` as when it called, and must not have hung up. Otherwise nothing is consumed or told, and it can come again.
- **What remains:** an interrupt that reaches cc after that check, while the answer is on its way, still counts an answer the agent does not get. So does one whose turn end cc has not counted yet once the next turn has begun: cc raises `turnEndSeq` just after it lists the session `idle`, and not at all for a turn of a session renewal.
- A caller cc lists as `idle` while something of its session still calls tools (a background subagent) consumes nothing: a pause ends when the session reads in a turn of its own.
- A finished command's exit code stays news until a message or an own result gave it.
- What a program does with what it got is not looked at: a `run_code` read counts.

## Messages

Sent with cc's `send_prompt`, marked as the plugin's (`lib/observerPost.js`, texts in `lib/observerMessages.js`).

- **One at a time** per cc session, built when it is sent, holding all that is due for all shells it observes.
- **When:** while the session is idle. News during a turn comes as one message after it; until cc's session list changes, held news costs no request.
- **The buffer-full notice** is sent alone, once per pause, also during a turn when the session's model takes a message then (cc's `resolveMidTurnSteering`).
- **No output:** a message holds no terminal text. It says what happened, in which shell (its id and the name from `open_shell`; not its title, which a program sets), with exit codes and positions.
- **All new output:** besides each command's own range, every range not told yet is named, so that prompts and echoed lines can be consumed too.
- **Full-screen program** that shows, with output not told yet: the message names the positions of its output, which stay readable after it quit, and says that they read as fragments and that `read_shell` without `since` returns its screen while it shows. The screen covers only what was printed since the program went full-screen (`OutputLog.screenFrom`); ranges before that are named apart, in the same message.
- **Fragments:** a list of ranges that a full-screen program printed part of says that it reads as fragments (`OutputLog.fullScreenIn`); `read_shell` does not mark them.
- **A full-screen program that died** without leaving the alternate screen counts until the shell marks a prompt: from then on output is ordinary output, and no screen covers it. In a shell that marks no prompts the screen counts until it is left or reset.
- **Long lists** (exit codes, ranges) name at most `REPORT_ITEMS_MAX`; the earlier exit codes are counted, and the earlier ranges are given as one, marked `(in part)`.
- **Failed sends:** nothing is told. It is built and sent again after `RETRY_MS` or at the next change of the session list. A send whose outcome is unknown is repeated too, so one message can arrive twice; its positions show that.

## The pause

While a shell is observed, its output log keeps the last `OBSERVED_MAX_CHARS` characters, and everything from the slowest observer's first unconsumed position, however much that is. Consuming alone discards nothing. When the last observation of a running shell ends, the log is cut back to `LOG_MAX_CHARS` at once; an ended shell keeps its output until its pane is closed.

- An observer whose unconsumed output reaches `OBSERVED_MAX_CHARS` pauses the terminal, until it has consumed all of it or stops observing. Each observer's own buffer decides.
- **What a pause does:** the backend stops reading cc's terminal. A program that keeps printing stops once the buffers on the way are full.
- **Keys reach the program during a pause**, Ctrl+C included. This needs a cc, and for a remote System a code-system, whose terminal helper reads input while its output is not being read. After a paste of more than about 64 KiB during a pause, later keys wait until it resumes.
- **The notice is sent once per pause,** and a message never lifts a pause. After the notice an observer gets at most the news it was not told yet, once; the terminal stays paused until the observer has consumed the output or the user stops it.
- **The observer's** own `type_shell` and `wait_shell` end with `reason: paused`. Another caller's `quiet` wait can end during the pause, since a paused terminal is silent.
- The page shows it, with a button that [stops the observing](features.md#who-observes-a-shell).

## How observing ends

| Cause | The observer is told |
|---|---|
| `observe_shell` with `stop` | no |
| the user's **Stop observing** | yes |
| the shell becomes private | yes; raising the level later does not resume |
| the shell exits or fails | yes, with the exit codes and positions not told yet |
| its pane is closed | yes, with the exit codes not told yet and that unread output is gone |
| the cc session ended | no |
| the shell turns out unable to report commands (`wake: commands`) | yes |

- Every ending lifts that observer's hold on the terminal.
- **A session has ended** when cc lists no row with its id, or a row that is `exited` or `crashed` without `rewriteBlocksPrompts`. A rewind, prune or model switch is not an end.
- The backend hears of changes over cc's `/ws` (`lib/ccLink.js`), which it holds only while someone observes or an ending is unsent. A list it could not fetch is asked for again after `RETRY_MS`.
- An ending not yet told is dropped when the session observes that shell again.

## Accepted consequences

- A paused terminal stops a program that keeps printing: a dev server stops answering, an SSH session may time out. A stuck or usage-limited observer causes this until it is stopped.
- Redrawn lines (progress bars, some REPL prompts) stand in the output once per redraw.
- With `wake: commands`, a program that keeps running fills the buffer without waking the observer until the notice.
- What a full-screen program printed is fragments: of its screens only the current one can be read. The fragments stay unconsumed, and count against the buffer until they are read or skipped.
- An observer that never reads or skips fills its buffer, however little its messages' news was.
- Unread output of a closed shell is lost.
- When the observer is a worker session, every wake is a turn, and its end also wakes its conductor.
