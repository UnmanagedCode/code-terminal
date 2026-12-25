# Agent shells

> See also: [README](../README.md) · [features](features.md) · [protocol](protocol.md) · [architecture](architecture.md)

cc agents reach the plugin's shells through typed MCP tools, so an agent and the user can work in the **same** shell: logins and sudo, dev servers, SSH, REPLs. The user decides per shell what agents may see and type. Ordinary commands stay on the agent's own Bash.

The skill `code-terminal:shared-terminals` (`claude/skills/shared-terminals/SKILL.md`, declared by the manifest's `claudePlugin`) teaches agents when to share a shell, how to hand over to the user and how to wait.

**Access levels guide cooperating agents. They are not a barrier against hostile local code:** any local process can call the tool endpoint and claim any session id, and can call the access route with a forged `Origin`.

## Access

Each shell has one level (`ACCESS_LEVELS`, `shared/terminal.js`), least first:

| Level | Agents may |
|---|---|
| `private` | see that the shell exists: id, number, checkout, link |
| `read` | also read it and wait on it |
| `type` | also type into it, and close it when an agent opened it |

- **Start:** a shell the user opens (**Restart** included) is `private`; one an agent opens is `type`.
- **Change:** only `PUT /api/sessions/:id/access` ([protocol](protocol.md#rest)). No tool changes a level. The page's [switch](features.md#the-access-switch) does.
- Raising a level shares everything the shell has printed, cleared text included, back to the oldest output still kept. Lowering applies to the next call, and `private` ends a call that reads, waits or types, also when the shell is shared again before the call is over.
- Levels live in memory: a plugin restart loses them, with the shells.

## Scope

- **Caller:** the live cc session (`status` neither `exited` nor `crashed`) whose `sessionId` equals the call's `caller.sessionId`, looked up in cc on **every** call. No such session, or a failed lookup, refuses the call. `caller.project` is ignored.
- **A conductor** (a session of project `.conduct`) covers every shell. **Any other session** covers the shells of exactly its own checkout: same project and same worktree, where the main checkout is a checkout of its own.
- Scope is not access: a conductor is stopped by `private` like everyone else.
- **Plan mode** (the session's current `mode`) allows `list_shells`, `read_shell` and `wait_shell`.
- **Order of checks:** caller → plan mode → shell exists and is in scope → access → opened by an agent (close) → running (type) → user line (type).
- **Before those:** an unknown tool is refused before the caller is looked up. Arguments of the wrong shape (not an object, an unknown name, a missing `shell`, anything unusable in what `type_shell` is to type, its `quietMs` and `timeoutMs` included) are refused after plan mode and before the shell is looked at, so they are reported for a shell out of reach too. Other ranges, positions and what `wait_shell` waits for are checked after access.

## Tools

Declared in `conductor.plugin.json` (descriptions, input and output schemas), implemented in `lib/tools.js`. cc offers them as `code-terminal__<name>`.

| Tool | Arguments | Needs | Plan mode |
|---|---|---|---|
| `list_shells` | — | — | yes |
| `open_shell` | `name`; a conductor also `project` and, for a worktree, `worktree` | — | no |
| `read_shell` | `shell`; `lines` of scrollback above the screen, **or** `since` | `read` | yes |
| `type_shell` | `shell`; `text`, `keys` or both (text goes first) and `quietMs`, **or** `steps`; `timeoutMs` | `type` | no |
| `wait_shell` | `shell`; `text`, `command`, `quietMs`, `since`, `timeoutMs` | `read` | yes |
| `close_shell` | `shell` | `type`, and opened by an agent | no |

- An argument a tool does not know is refused. An empty `keys` or `text` array counts as omitted. Ranges: the constants at the top of `lib/tools.js`.
- **`text`** may hold no control character except newline (presses Enter) and tab. **`keys`** are names (`lib/keys.js`): `Enter`, `Tab`, `Escape`, arrows, `F1`–`F12`, `Ctrl+<letter>`, `Alt+<character>`, …; an unknown name is refused with the list. Arrows, Home and End follow the program's application-cursor mode.
- **Results** are JSON and complete; cc gives `run_code` programs the JSON and a session's own calls a shortened [text view](#what-a-result-shows).
- For a private shell, every field of a `list_shells` entry after `link` is `null`.
- **`link`** opens the shell's checkout in cc and shows the shell ([rules](protocol.md#shell-link)): `http://cc.internal/#plugin/code-terminal/?project=<p>[&worktree=<w>]&shell=<id>`.
- **Lifetime:** a shell outlives the session that opened it. It ends with `close_shell`, the user closing its pane or tab, a plugin or cc restart, or the deletion of its worktree ([sweep](architecture.md#worktree-sweep)). If cc gives up on an `open_shell` call, the shell is closed, since nobody learned its id.
- **Limit:** `AGENT_SHELLS_PER_CHECKOUT` (`lib/sessionManager.js`) agent-opened shells per checkout, counting ended ones and opens in progress.
- Typing by an agent never detaches the browser.

## Typing in steps

`type_shell` types, waits until the shell settles, and returns what it shows. `steps` is a list of `{text, keys, quietMs}`; a call with top-level `text`, `keys` and `quietMs` is the same with one step. The sequence is in `lib/shellType.js`.

- **One step is one write:** its text, then its keys. Arrows, Home and End follow the mode the program is in when the step is sent.
- **All steps are checked before any is typed.** A refusal names the place (`steps[2].keys[0]`), never the text. At most `STEPS_MAX` steps (`lib/tools.js`).
- **Between steps:** the next one is sent after `quietMs` of the step before (`STEP_QUIET_MS` when omitted) without output, counted from the later of the send and the last output. A shell that never falls silent gets it `STEP_BUSY_MS` after that time.
- **When two steps are needed:** a program can take two keys that arrive together for something else. `more` drops a pattern that comes in the same write as its `/`; vim reads Escape and a following `OA` as the Up arrow.
- **Several commands to run:** put them in one `text`, a line each. A step typed while the command of an earlier one still runs is input to that command.

After the last step the call ends with the first of these:

| `reason` | Holds when |
|---|---|
| `command` | the last step pressed Enter at the shell's prompt, and its input has [finished](#command-completion) |
| `exit` | the shell is not running |
| `quiet` | nothing was printed for the step's `quietMs`. Omitted: `QUIET_RUNNING_MS` while the last step's command runs and has drawn no screen, else `QUIET_SETTLED_MS` |
| `timeout` | `timeoutMs` passed since the call began |

**Before each later step**, checked in this order, the sequence stops for good when:

| What happened | The call returns |
|---|---|
| the user made the shell private | `SHELL_PRIVATE`, with how many steps were typed and no shell text; also during the last wait |
| the shell ended | `reason: exit` |
| the user lowered access to `read` | `reason: access` |
| the user pressed any key since the first step was sent, Enter and Ctrl+C included | `reason: user-typed` |
| another agent call typed in the shell | `reason: other-input` |
| `timeoutMs` passed | `reason: timeout` |
| cc hung up | nothing |

- Such a stop comes at once, not after the silence. `sent` and `unsent` count the steps; the rest of the result is as usual.
- **Lowered access is not forgotten:** the user raising it again, at once or later, does not let the call go on.
- The first step is refused instead, with the codes under [Refusals](#refusals); there too, access lowered since the call reached the shell counts, also when it was raised again.
- In the last wait everything is typed already, so the user typing or lowering access to `read` does not end it.

| Field | Holds |
|---|---|
| `commands` | the finished commands of every step, as in `wait_shell` |
| `running` | a command of this call is still tracked and unfinished; never in a shell that has ended |
| `untracked` | why the result of an input is not in `commands`; of several, the latest input's reason |
| `since` | what to pass to `wait_shell`: where the input was sent whose command can still give a result, also while `untracked` says `full-screen`, `not-started` or, before the first prompt, `unsupported`; with none, that of the last step that pressed Enter; with none, that of the last step |

## What a result shows

`read_shell`, `type_shell` and `wait_shell` describe the shell in the same fields (`lib/shellShown.js`):

| Field | `view: 'screen'` | `view: 'output'` |
|---|---|---|
| `text` | one line per row, without trailing spaces; the cursor's row is line `scrollback + cursor.row`, counted from 1 | everything printed after `from` |
| `from` | `null` | the [position](#positions) where `text` starts |
| `cursor` | `{row, col}`, from 1; row 1 is the top of the screen. It can stand to the right of its line's end | `null` |
| `rows`, `scrollback` | the screen's height; how many lines of `text` are above the screen | `null` |

- **`type_shell` and `wait_shell`** give the screen when a full-screen program shows, or when the cursor was put at a row and column (CSI `H` or `f`) since the first step was sent, or since `since`. A move at the very position of an input counts only when it came after the input. That covers `top`, which never goes full-screen, and a vim that has just quit. Otherwise they give the output.
- **`read_shell`** gives the output with `since`, else the screen.

**Text view** (`lib/toolViews.js`):

- **Repeated rows:** three or more identical rows of a screen become `[rows 3-62: ~]`, or `[rows 3-62: empty]`, numbered as `cursor.row`. Scrollback lines, shown under `--- scrollback, N lines`, become `[N lines: …]`. Nothing is dropped: the marker holds the row's text. A single row that itself reads like a marker, or like `--- screen`, gets one too: `[rows 4-4: [rows 2-4: Y]]`. Rows that read `empty` are never collapsed.
- **Limits:** the last `RECENT_MAX_CHARS` characters of output from `type_shell` and `wait_shell`, shared by the outputs of several commands, and of a matched line; the last `VIEW_MAX_CHARS` of a screen and of what `read_shell` returns. A cut text says how much is missing and which call returns it.
- **`since`** of `type_shell` stands in the first line, after `position`, unless the call ended with `reason` `command` or `exit`: those leave nothing to wait for.
- **A finished command** shows its exit code and its own output; beside a screen, the exit code only.

## Refusals

Answered as `{error, code, details?}`; `details` is `{shell, link}` when one shell is concerned. No refusal or log repeats typed text.

| Code | When | What to do |
|---|---|---|
| `CALLER_UNKNOWN` | no live cc session matches the caller | call from a cc session's own tools |
| `PLAN_MODE` | open, type or close in plan mode | put the step in the plan |
| `SHELL_UNKNOWN` | no such shell in scope (the same answer for both) | `list_shells` |
| `SHELL_PRIVATE` | read, wait, type or close on a private shell, or one that became private during the call | ask the user to raise its access |
| `SHELL_READ_ONLY` | type or close at `read`, or access lowered to it before the first step | ask the user to allow typing |
| `SHELL_USER_OPENED` | close on a shell the user opened | ask the user to close it |
| `SHELL_NOT_RUNNING` | type into an ended shell | open a new one |
| `USER_TYPING` | the user has an unfinished line; nothing was typed | ask the user to press Enter or Ctrl+C there, or use another shell |
| `SHELL_LIMIT` | the checkout is at its limit | close one |
| `OUT_OF_SCOPE` | `open_shell` names a checkout that is not the caller's | omit `project` and `worktree` |
| `PROJECT_REQUIRED` | a conductor's `open_shell` names no project | name it |
| `INVALID_ARGUMENT`, `TOOL_UNKNOWN` | the call itself is wrong | the text names the rule |
| `INTERNAL` | a fault in the backend, logged there | — |
| `HOST_*`, `SHELL_SETUP_FAILED`, cc's own codes | passed through ([protocol](protocol.md#rest)); `HOST_REFUSED` when cc gave no code | the original text |

## Positions

A shell's output is also kept as plain text (`lib/outputLog.js`), addressed by **position**: the number of characters printed since the shell started. Positions never shift.

- Escape sequences are dropped, also when split across messages. A line break is one newline; a carriage return that rewrites a line starts a new one; cursor-right becomes spaces; other cursor moves start a new line unless the text is already at the start of one.
- A carriage return at the very end of the output is not a newline yet: it could be the first half of a line break, and positions must not shift. It becomes one when more output arrives.
- The last `LOG_MAX_CHARS` characters are kept. A `since` older than that sets `missed`; in `wait_shell`, so does a command whose output is not all kept.
- **`position`** in a result is where the output ends: a screen shown with it is never older. `type_shell` also returns [`since`](#typing-in-steps), a position just before its input. Passing either as `since` misses nothing.
- Programs that draw a screen repaint, so their output text is fragments: read the screen instead.

## Waiting

`type_shell` already waits until the shell settles; `wait_shell` is for what takes longer. It ends with the first of these that holds, checked in this order:

| `reason` | Holds when |
|---|---|
| `text` | one of `text` (literal, case-sensitive) is in the output after `since` |
| `command` | `command` is true and the input typed at `since` has finished |
| `exit` | the shell is not running |
| `untracked` | `command` is true and cannot end this wait; the result's `untracked` says [why](#command-completion). At once, also when `text` or `quietMs` is given |
| `quiet` | nothing was printed for `quietMs`, counted from the later of the call and the last output, so time spent looking up the caller counts |
| `timeout` | `timeoutMs` passed |

- `command` needs a `since` that is where an input that pressed Enter was sent (`INVALID_ARGUMENT` otherwise); the last `RECORDS_MAX` such inputs are known. Of several at one position, the latest counts; when that is input to a running command that was typed at the same position, the command counts, whether it still runs or has finished.
- `since` defaults to the moment of the call, so older text is never a match. With an earlier `since`, `match.beforeCall` marks a match printed before the call. `alreadyOnScreen` says whether a wanted text was visible at the moment of the call.
- The echo of typed input is output too: wait for text the command line does not contain.
- The longest wait plus the caller lookup's deadline stays below `mcp.timeoutMs` (pinned by `tests/manifest.test.mjs`).

## Command completion

`wait_shell` with `command: true` returns `commands`: each finished command of the input typed at `since`, as `{exitCode, output}`, in order. They are there with `text`, `quiet` and `timeout` too. `type_shell` returns the same for all its steps. The shell integration prints invisible [marks](protocol.md#shell-marks); `CommandTracker` (`lib/commandTracker.js`) matches them to what was typed. Needs bash 4.4, or zsh 4.3.17 with its `zsh/zselect` module, or newer.

**An agent never gets the result of the user's command as its own.** When the user's input could be involved, there is a reason instead of a result.

| The input | Result |
|---|---|
| a command, a pipeline | one command with the shell's `$?` |
| ended by Ctrl+C, a signal, Ctrl+Z | 130, 128+n, 148 |
| a command over several lines | one command |
| several commands | one entry each |
| an empty line, a syntax error, Ctrl+C at the prompt, a failed `!` expansion in zsh | one entry with `exitCode: null`; its output holds the prompt, the typed line and any error |
| `cmd &` | 0 at once |
| `exit`, `exec cmd` | reason `exit`, with the code in `state.code` |
| `exec` of another shell | nothing until the time limit; input after it is `program-running` |

**Reasons** (`untracked`), decided when the agent types, or when other input arrives before the command starts. The constants are in `lib/commandTracker.js`.

| Reason | When |
|---|---|
| `unsupported` | another login shell, or one too old; also no first prompt within `FIRST_PROMPT_MS`, which holds for the moment only |
| `program-running` | something runs at the time of typing: a program, SSH, a REPL, a nested shell |
| `user-typed` | the user pressed a key less than `SETTLE_MS` before the agent typed, or before the prompt now showing appeared and that is less than `SETTLE_MS` ago; or submitted a line nothing answered yet (with no time limit: they may be inside a block); or typed before the agent's input finished |
| `other-input` | the shell showed its prompt with input already waiting; or, since that prompt, an agent sent input that has no result yet, less than `SETTLE_MS` ago; or another agent input came before the command started |
| `not-started` | the line is at the prompt for `NOT_STARTED_MS`: an open quote or block, or a failed `!` expansion in bash |
| `full-screen` | the command runs and shows a full-screen program |

- `not-started`, `full-screen` and a late first prompt hold for the moment only: a later wait with the same `since` can still get the result.
- Input that arrives while the agent's command runs does not take that command away, only the lines after it.
- **The prompt ends an agent's earlier input:** once the shell shows a prompt with no input waiting, whatever agents sent before it no longer matters, so a command typed right after a program was quit has its result. Agent input that is still on its way to the shell when that prompt is printed can be taken for the next command.
- An agent's own Ctrl+C does not take its running command away either. When the program ignores the Ctrl+C and still runs, a line typed after it goes to the program and is `program-running`.
- **An Enter that crosses a prompt:** when the user's Enter came less than `SETTLE_MS` before a prompt and may not be answered, a line break in the output after that prompt counts as their unfinished line, and agents get `user-typed` until the next command. A prompt of several lines looks the same, so there one agent input goes untracked.
- After a multi-line input whose lines were one command, the wait ends `SPLIT_GRACE_MS` after the prompt.

**Limits**

- Output printed by the user's own prompt hooks may be included.
- After Ctrl+Z the stopped command counts as finished.
- Keys the user types while a command runs show in its output.
- A startup file that is sourced again and assigns `PROMPT_COMMAND` removes the bash hook, and live history sharing with it: input is then `program-running` until a new shell is opened.

**Fake marks.** Each shell's marks carry a random id, so marks in ordinary files and recordings of other shells are ignored. A program that learns this shell's id (`set` shows it, a raw recording of this shell holds it) can fake them.

- It can end a wait early, give it a wrong exit code or output range, or make agents see `untracked`.
- It cannot change access, release or set the user's line (marks never reach `UserLine`, and `type_shell` never asks the tracker), shift positions or text, write input to the shell, change the page, or grow memory: a mark is at most `OSC_MAX` characters (`lib/outputLog.js`), and an input gets at most one command per line.

## The user-line rule

`type_shell` is refused with `USER_TYPING` while the user has an unfinished line, so an agent's text does not land in the user's half-typed line. The check and the send happen in one synchronous step, before every step of a sequence; a later step is not refused but [left untyped](#typing-in-steps).

`UserLine` (`lib/userLine.js`) counts the characters on the line from what the browser sends. It keeps the count only, never the characters, and agents see only whether a line is open. The page is told the same yes/no and [tells the user](features.md#when-your-line-blocks-agents) when their line keeps agents out.

| The user sends | The line |
|---|---|
| Enter, Ctrl+C | closed |
| a printable ASCII character | open, one longer |
| Backspace, Ctrl+U | one shorter, or empty; no change when the length is unknown |
| Ctrl+D, Z, `\`, L, S, Q, G | no change |
| a paste (its newlines do not submit), arrows and other escape sequences, Tab, non-ASCII, any other control key, the whole key after Ctrl+V (also one that starts with Escape, such as Alt+Enter) | open, length unknown: only Enter or Ctrl+C closes it |
| focus and mouse reports, query replies | not typing |

- **No time limit:** a half line stays open when the browser closes or detaches.
- **A returning prompt does not close it:** text typed while a command ran is not yet visible to the shell when it prints its prompt, and then appears on the new line. An agent's text would land in it.
- **Limit:** Enter closes the line also inside an open quote or block (`for i in 1 2`, `echo "abc`). `type_shell` is then accepted, and an agent's text becomes part of the user's unfinished command.
- **Programs:** the same rule holds inside a program, a password prompt included. After a lone key there (`y` at a prompt, `j` in `less`) agents stay blocked until Enter, Ctrl+C, or the end of the full-screen program.
- **Leaving full screen** closes the line, unless the user pressed **two or more** keys within `TYPE_AHEAD_MS` before it: those may be type-ahead for the shell. One recent key counts as the one that quit the program (`q` in `less`).
  - **Still blocked:** quits of several keys in that time, such as tmux's Ctrl+B `d`, or movement keys right before `q`. Enter in the shell frees it.
  - **Accepted risk:** when a full-screen program ends by itself and the user typed exactly one character for the shell just before, that character does not block an agent.
- The user may type into an agent's half line; from then on agents are refused until it is submitted.
