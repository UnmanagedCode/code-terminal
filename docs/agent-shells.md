# Agent shells

> See also: [README](../README.md) · [features](features.md) · [protocol](protocol.md) · [architecture](architecture.md)

cc agents reach the plugin's shells through typed MCP tools, so an agent and the user can work in the **same** shell: logins and sudo, dev servers, SSH, REPLs. The user decides per shell what agents may see and type. Ordinary commands stay on the agent's own Bash.

**Access levels guide cooperating agents. They are not a barrier against hostile local code:** any local process can call the tool endpoint and claim any session id, and can call the access route with a forged `Origin`.

## Access

Each shell has one level (`ACCESS_LEVELS`, `shared/terminal.js`), least first:

| Level | Agents may |
|---|---|
| `private` | see that the shell exists: id, number, checkout, link |
| `read` | also read it and wait on it |
| `type` | also type into it, and close it when an agent opened it |

- **Start:** a shell the user opens (**Restart** included) is `private`; one an agent opens is `type`.
- **Change:** only `PUT /api/sessions/:id/access` ([protocol](protocol.md#rest)). No tool changes a level. The page has no switch for it.
- Raising a level also exposes what the shell printed before. Lowering applies to the next call, and `private` ends a wait in progress.
- Levels live in memory: a plugin restart loses them, with the shells.

## Scope

- **Caller:** the live cc session (`status` neither `exited` nor `crashed`) whose `sessionId` equals the call's `caller.sessionId`, looked up in cc on **every** call. No such session, or a failed lookup, refuses the call. `caller.project` is ignored.
- **A conductor** (a session of project `.conduct`) covers every shell. **Any other session** covers the shells of exactly its own checkout: same project and same worktree, where the main checkout is a checkout of its own.
- Scope is not access: a conductor is stopped by `private` like everyone else.
- **Plan mode** (the session's current `mode`) allows `list_shells`, `read_shell` and `wait_shell`.
- **Order of checks:** caller → plan mode → shell exists and is in scope → access → opened by an agent (close) → running (type) → user line (type).
- **Before those:** an unknown tool is refused before the caller is looked up. Arguments of the wrong shape (not an object, an unknown name, a missing `shell`, unusable `text` or `keys` to type) are refused after plan mode and before the shell is looked at, so they are reported for a shell out of reach too. Ranges, positions and what `wait_shell` waits for are checked after access.

## Tools

Declared in `conductor.plugin.json` (descriptions, input and output schemas), implemented in `lib/tools.js`. cc offers them as `code-terminal__<name>`.

| Tool | Arguments | Needs | Plan mode |
|---|---|---|---|
| `list_shells` | — | — | yes |
| `open_shell` | `name`; a conductor also `project` and, for a worktree, `worktree` | — | no |
| `read_shell` | `shell`; `lines` of scrollback above the screen, **or** `since` | `read` | yes |
| `type_shell` | `shell`; `text`, `keys` or both (text goes first) | `type` | no |
| `wait_shell` | `shell`; `text`, `quietMs`, `since`, `timeoutMs` | `read` | yes |
| `close_shell` | `shell` | `type`, and opened by an agent | no |

- An argument a tool does not know is refused. An empty `keys` or `text` array counts as omitted. Ranges: the constants at the top of `lib/tools.js`.
- **`text`** may hold no control character except newline (presses Enter) and tab. **`keys`** are names (`lib/keys.js`): `Enter`, `Tab`, `Escape`, arrows, `F1`–`F12`, `Ctrl+<letter>`, `Alt+<character>`, …; an unknown name is refused with the list. Arrows, Home and End follow the program's application-cursor mode.
- **Results** are JSON and complete. The text view (`lib/toolViews.js`) keeps the last `VIEW_MAX_CHARS` characters of a shell's text and says how many it left out.
- For a private shell, every field of a `list_shells` entry after `link` is `null`.
- **`link`** opens the shell's checkout in cc: `http://cc.internal/#plugin/code-terminal/?project=<p>[&worktree=<w>]&shell=<id>`.
- **Lifetime:** a shell outlives the session that opened it. It ends with `close_shell`, the user closing its pane or tab, a plugin or cc restart, or the deletion of its worktree ([sweep](architecture.md#worktree-sweep)). If cc gives up on an `open_shell` call, the shell is closed, since nobody learned its id.
- **Limit:** `AGENT_SHELLS_PER_CHECKOUT` (`lib/sessionManager.js`) agent-opened shells per checkout, counting ended ones and opens in progress.
- Typing by an agent never detaches the browser.

## Refusals

Answered as `{error, code, details?}`; `details` is `{shell, link}` when one shell is concerned. No refusal or log repeats typed text.

| Code | When | What to do |
|---|---|---|
| `CALLER_UNKNOWN` | no live cc session matches the caller | call from a cc session's own tools |
| `PLAN_MODE` | open, type or close in plan mode | put the step in the plan |
| `SHELL_UNKNOWN` | no such shell in scope (the same answer for both) | `list_shells` |
| `SHELL_PRIVATE` | read, wait, type or close on a private shell | ask the user to raise its access |
| `SHELL_READ_ONLY` | type or close at `read` | ask the user to allow typing |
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
- The last `LOG_MAX_CHARS` characters are kept. A `since` older than that sets `missed`.
- `type_shell` returns the position just **before** its input, `read_shell` one that its screen is never older than. Passing either as `since` misses nothing.
- Full-screen programs repaint, so their output text is fragments: read the screen instead.

## Waiting

`wait_shell` ends with the first of these that holds, checked in this order:

| `reason` | Holds when |
|---|---|
| `text` | one of `text` (literal, case-sensitive) is in the output after `since` |
| `exit` | the shell is not running |
| `quiet` | nothing was printed for `quietMs`, counted from the later of the call and the last output, so time spent looking up the caller counts |
| `timeout` | `timeoutMs` passed |

- `since` defaults to the moment of the call, so older text is never a match. With an earlier `since`, `match.beforeCall` marks a match printed before the call. `alreadyOnScreen` says whether a wanted text was visible at the moment of the call.
- The echo of typed input is output too: wait for text the command line does not contain.
- The longest wait plus the caller lookup's deadline stays below `mcp.timeoutMs` (pinned by `tests/manifest.test.mjs`).

## The user-line rule

`type_shell` is refused with `USER_TYPING` while the user has an unfinished line, so an agent's text never lands in the user's half-typed command. The check and the send happen in one synchronous step.

`UserLine` (`lib/userLine.js`) counts the characters on the line from what the browser sends. It keeps the count only, never the characters, and agents see only whether a line is open.

| The user sends | The line |
|---|---|
| Enter, Ctrl+C | closed |
| a printable ASCII character | open, one longer |
| Backspace, Ctrl+U | one shorter, or empty; no change when the length is unknown |
| Ctrl+D, Z, `\`, L, S, Q, G | no change |
| a paste (its newlines do not submit), arrows and other escape sequences, Tab, non-ASCII, any other control key, the whole key after Ctrl+V (also one that starts with Escape, such as Alt+Enter) | open, length unknown: only Enter or Ctrl+C closes it |
| focus and mouse reports, query replies | not typing |

- **No time limit:** a half line stays open when the browser closes or detaches.
- **Programs:** the same rule holds inside a program, a password prompt included. After a lone key there (`y` at a prompt, `j` in `less`) agents stay blocked until Enter, Ctrl+C, or the end of the full-screen program.
- **Leaving full screen** closes the line, unless the user pressed **two or more** keys within `TYPE_AHEAD_MS` before it: those may be type-ahead for the shell. One recent key counts as the one that quit the program (`q` in `less`).
  - **Still blocked:** quits of several keys in that time, such as tmux's Ctrl+B `d`, or movement keys right before `q`. Enter in the shell frees it.
  - **Accepted risk:** when a full-screen program ends by itself and the user typed exactly one character for the shell just before, that character does not block an agent.
- The user may type into an agent's half line; from then on agents are refused until it is submitted.
