# Architecture

> See also: [README](../README.md) · [observing](observing.md) · [features](features.md) · [protocol](protocol.md) · [agent shells](agent-shells.md)

```
browser pane ──ws "api/sessions/<id>/io"──▶ cc /plugins/code-terminal/ proxy ──▶ backend (wsGateway → Session)
cct (a terminal) ──the same socket and REST──▶ cc proxy ──▶ backend
backend ──ws, no Origin──▶ $CONDUCTOR_URL/api/terminal?spec=…   (a local or provider System)
backend ──ws, no Origin──▶ $CONDUCTOR_URL/ws; HTTP ──▶ …/mcp/tools/send_prompt, …/api/settings/models   (while a shell is observed)
backend ──HTTP──▶ $CONDUCTOR_URL/api/projects, /api/projects/:name/location, /api/projects/:name/worktrees, /api/instances, /api/exec
cc agent ──MCP──▶ cc ──HTTP, no Origin──▶ backend /api/mcp (mcpRoute → tools → Session)
```

cc is only the byte pipe: the backend owns sessions, scrollback and reattach. A terminal dies with cc; the backend survives a cc restart (cc re-adopts it).

## Backend modules (`lib/`)

`server.js` is wiring only: it builds the collaborators below and mounts them.

| Module | Responsibility |
|---|---|
| `config.js` | `PORT`, `CONDUCTOR_URL`, `CONDUCTOR_PLUGIN_DATA_DIR` → `{port, conductorUrl, dataDir}`; standalone without `CONDUCTOR_URL`; throws when `CONDUCTOR_URL` is set without an absolute data dir |
| `migrateLegacyDataDir.js` | run at boot before the store opens; moves a legacy store found in the projects root into the data dir; idempotent; refuses a non-empty data dir |
| `migrateLayoutShellIds.js` | run at boot after it; shortens the UUIDs that stored layouts name shells by to their first 8 characters, a valid [shell id](protocol.md#layouts); idempotent; leaves a file that is not JSON and warns; a failed write stops the boot |
| `requestGuard.js` | `requestRefusal`: the Origin/Host rule for upgrades and API requests; `toolCallRefusal`: the rule for cc's tool calls |
| `securityHeaders.js` | `CSP` and `SECURITY_HEADERS`, sent on every response |
| `refusal.js` | `Refusal`: a status + `{code, error}`, cc's or the plugin's |
| `ccClient.js` | cc REST and `openTerminal`, each with a deadline and a byte cap; parses a pre-upgrade refusal body |
| `ccLink.js` | cc's `/ws`: calls back on each change of the session list and each connect, reconnecting with backoff; open only while the observers need it |
| `observers.js` | who observes which shell, what each was told and consumed, when news is due, when a terminal is held and how observing ends; no I/O of its own ([observing](observing.md)) |
| `observerPost.js` | per cc session one send at a time, when the session can take it, and the retry |
| `observerMessages.js` | the messages' texts |
| `covered.js` | a set of position ranges |
| `ptyProbe.js` | per-`(system, remoteId)` terminal availability |
| `shellLaunch.js` + `shell/` | integration install per System; `buildSpec` |
| `session.js` | one terminal: upstream socket, headless mirror, output log, access level, observers to show and hold for, one client, agent input, state, change events, backpressure |
| `wholeOutput.js` | cuts the output into whole characters and whole escape sequences before it reaches the mirror and the page |
| `outputLog.js` | the output as plain text with absolute positions, bounded; reports OSC strings with their position |
| `commandTracker.js` | which finished commands belong to an agent's input, from the shell's marks and what was typed; whether the user typed at the prompt that shows; no I/O, injected clock |
| `terminalColors.js` | answers colour queries for the mirror |
| `sessionManager.js` | the registry and its shell ids: create (location → spec → open), get, list, kill, killCheckout, closeAll; the limit on agent-opened shells |
| `worktreeSweep.js` | closes agent shells of deleted worktrees |
| `layoutStore.js` | per-checkout layout files (get, put, remove), atomic writes (a uniquely named temp file renamed over the old one) |
| `api.js` | the REST router |
| `mcpRoute.js` | the tool-call envelope: guard, body, format, abort when cc hangs up |
| `callers.js` | a call's cc session → conductor or not, checkout, plan mode; `covers` |
| `tools.js` | one handler per tool: order of checks, refusals, JSON results |
| `toolViews.js` | the text view of each result |
| `shellWait.js` | the wait conditions (injectable clock), for `wait_shell` and for typing |
| `shellType.js` | a sequence of typed steps: the silence between them, what stops it, how the last wait ends |
| `shellShown.js` | what a shell shows, as screen or output: the fields the tools share |
| `keys.js` | key names → bytes |
| `wsGateway.js` | the `io` upgrade: guard → lookup → attach, with the URL's size, connection ID and takeover |

`shared/layout.js` holds the layout validator and limits, and `shared/terminal.js` the terminal limits (`SCROLLBACK_LINES`, `TITLE_MAX_CHARS`), access levels and fallback colours, and `shared/terminalInput.js` what input bytes mean (Ctrl and cursor keys); the frontend imports the same files.

## Session lifecycle

- **Number:** each session gets the next per-project `ordinal` from the manager.
- **Create:** `cc.projectLocation` → `shellLaunch.specFor` (installs on first use per System) → `cc.openTerminal`. A refusal updates the pty probe's cache and is passed to the caller; a success marks the System available. The terminal comes back paused: `Session` subscribes, then resumes it, so output cc sends along with the upgrade response is not lost.
- **Whole pieces:** `WholeOutput` holds back an unfinished character or escape sequence until the rest arrives, and the mirror and the page get the same pieces. So an attach always falls between two whole sequences, whatever byte the program stopped at. For well-formed output this delays nothing visible. In malformed output, a control character inside an unfinished sequence, and an OSC or DCS ended by a bare ESC, take effect only once the sequence completes, where xterm alone would act at once. A sequence over `SEQUENCE_MAX_BYTES` is dropped whole; one that is never properly terminated can take the sequence that ends it along.
- **Mirror:** that output goes into an `@xterm/headless` terminal (`scrollback: SCROLLBACK_LINES`) with `@xterm/addon-serialize`.
- **Output log:** the same bytes also go into an `OutputLog`, synchronously, from the shell's start and whatever its access level, so raising the level needs no copying ([positions](agent-shells.md#positions)).
- **Agent input** goes straight upstream, in the same chunks as the browser's. It never attaches.
- **Command tracker:** fed synchronously with the marks and new output from the log, the user's key presses, and agents' input. `fullScreen` is true only while the mirror has caught up with the log, so it never describes a program from before the marks.
- **Attach:** let in or [refuse](protocol.md#session-io--get-apisessionsidiocolsnrowsn-websocket) → resize (when the attach names a size) → wait until the mirror has parsed everything written so far → send `hello`, the serialized snapshot, then the output that arrived meanwhile, then live output.
  - The snapshot carries text, colours and attributes, the cursor, the alternate screen, and the modes `@xterm/addon-serialize` writes. It does not carry the scroll region, character sets, tab stops, the saved cursor, newline mode, the colour of blank lines below the last text, or a wrap pending above the last text: a program that set one and goes on relying on it can look different in the page until it repaints.
- **States:** `running` → `exited` (cc's `exit` message) / `failed` (cc's `failed`) / `ended` (upstream closed without a message, e.g. 1006 when cc exits; or the session was killed). A session that ended by itself stays in the registry, replayable, until it is killed; a kill (`DELETE`, closing its checkout, `close_shell`, the worktree sweep) takes it out of the registry at once.
- **Backpressure:**
  - Output: the upstream socket is paused while unsent bytes to the client reach `CLIENT_HIGH_WATER_BYTES`, or unparsed bytes in the mirror reach `MIRROR_HIGH_WATER_BYTES`; also while an observer of the shell is [behind](observing.md#the-pause). Resumed when the client has none outstanding, the mirror is under its mark and no observer holds it. A program that keeps printing stops once the buffers on the way are full.
  - Input: the browser socket is paused while unsent input to cc reaches `UPSTREAM_HIGH_WATER_BYTES`, resumed at zero.
  - With no client attached, output still flows into the mirror.
- **Shutdown:** SIGTERM/SIGINT stops the worktree sweep and closes every upstream (`closeAll`).

## Who answers terminal queries

Programs ask the terminal things (device attributes, cursor position, modes, colours) and read the reply from their input. Two terminals parse the same output, the mirror and the page's xterm, so exactly one may answer: the **backend**, with or without a page.

- **Mirror:** its `onData` replies go upstream while the shell runs. It is created with `cursorBlink: true`, like the page's terminal, so mode reports match.
- **Colours:** the mirror has no theme. `TerminalColors` handles OSC 4/10/11/12 and their resets, and replies in xterm's format from what programs set, the page's last reported colours (`FALLBACK_COLORS` before any) and xterm's default palette.
- **The page stays silent** (`frontend/src/terminal/queryReplies.ts`): parser handlers swallow every sequence that asks, so nothing the page sends is filtered. A colour sequence asks when it has a `?` value; one that both sets and asks does not set the colour in the page.

- **`cct` stays silent** by never showing its terminal a query ([Command-line client](#command-line-client)): it cannot tell a terminal to swallow one.

## Command-line client

`client/cct.py`, one file on Python's standard library, read from disk on every download.

| Part | Does |
|---|---|
| `Endpoint` | parses the address; makes every connection (`connect`), REST request and WebSocket handshake, with the `Host` and `Origin` the [guard](protocol.md#request-guard) wants |
| `Socket` | WebSocket frames, non-blocking: masked sends through an outbox, reassembled receives, pong, close |
| `Screen` | filters the output, and builds what restores the terminal |
| `Keyboard` | tells keys from terminal reports; the detach key |
| `attach`, `relay` | raw mode and its undoing; the `select` loop |
| `run`, `main` | the commands; signals, messages and exit codes |

- **Output filter:** an allowlist (`CSI`, `MODES`, `ESC`, `OSC`, `COLOURS`) of what xterm.js handles, minus what asks something. Terminals answer many queries xterm.js ignores, so a list of queries to drop would never be complete. The allowlist also bounds what a program can leave switched on, so `RESTORE` has to cover it: a mode added to `MODES` needs its reset there.
- **Cut messages:** the backend cuts at `TERMINAL_WRITE_MAX_BYTES` (`lib/session.js`), also inside a sequence, so `Screen` keeps an unfinished one until the next message.
- **Restoring:** in `finally`, with the ending signals turned into exceptions, so every end takes the same path. What cannot be undone blindly is tracked: how the alternate screen was turned on (only `?1049` saves the cursor), the colours set (a reset would lose the user's palette) and origin mode (a reset moves the cursor).
- **Input against output:** no send blocks, so a paste into a program that echoes cannot stall both directions. The terminal is always read, because the detach key sits behind whatever was pasted before it; past `OUTBOX_LIMIT_BYTES` unsent, input is dropped to bound memory.
- **Detaching** (`Socket.finish`): sends the rest and a Close, and waits for the server's, which proves that the input was read. Exiting with output unread would reset the connection and lose it. The wait ends `LEAVE_WAIT_S` after the outbox last shrank. What has left it can still sit in the system's buffers or a tunnel's, and is not followed: without that answer, or when the server closes for a reason of its own, the detach message says that the last input may not have arrived.
- **Reports:** a read that ends in what may be the start of a report is held for `REPORT_WAIT_S`, then counts as keys.

## Worktree sweep

cc does not tell the plugin when a worktree is deleted. `worktreeSweep.js` lists the worktrees of each project that has a running agent-opened shell in one, every `SWEEP_INTERVAL_MS`; with no such shell it asks cc nothing.

- **Closes** an agent shell when its worktree is missing (or cc answers `PROJECT_UNKNOWN`) in `MISSES_TO_CLOSE` sweeps in a row, or at once when the worktree's `createdAt` differs from the one read at open (deleted and created again).
- **Any other cc error** closes nothing and starts the count again.
- Shells the user opened are never touched.

## Pty probe

- cc has no endpoint that reports pty support, so `ptyProbe.status(row)` opens `sh -c 'exit 0'` at 1×1 through the row's project and closes it.
- One probe per `(system, remoteId)`, deduplicated while in flight, cached for the process lifetime.
- 501 → `unavailable`, 502 → `unreachable` (both cached); any other refusal → `unknown` (not cached, logged).
- A row with `systemUnreachable` is `unreachable` without a probe.
- Real opens overwrite the cache: a 501/502 refusal sets it, a success sets `available`.

## Shell integration

- `shell/install.sh` (POSIX sh) runs on the target through `POST /api/exec`, as `sh -c <script> sh <base> <hash> <file> <content>…`:
  - `umask 077`; writes the files under `<base>/shell/<hash>/` via a temp dir + rename, with a `.complete` marker; an installer that finds the directory already there (another won the race) removes its temp dir; creates `<base>/history/`;
  - prints the login shell (passwd entry, then `$SHELL`, then `/bin/sh` — cc's own rule), `$HOME`, and `<base>`.
- `<base>`: local → the data dir; elsewhere → empty, meaning `$HOME/.local/state/code-terminal` on the target.
- `<hash>`: a content hash of the integration files, so a changed file installs into a new directory.
- Installs are cached per System; a failed one is forgotten so the next open retries.
- `shell/bashrc`: login files, then `HISTFILE=$CODE_TERMINAL_HISTFILE`, `histappend`, and a hook prepended to `PROMPT_COMMAND`: it prints the prompt [mark](protocol.md#shell-marks), runs `history -a; history -c; history -r`, keeps the start mark in `PS0`, and leaves the command's status in `$?` for the user's own `PROMPT_COMMAND`, without setting off `set -e` or an ERR trap. At each prompt its `set -x` trace is hidden; when a startup file turns on `set -x`, the lines of `shell/bashrc` that set the hook up are traced once. A bash before 4.4 and a nested bash only share history. Bash reads the history file after its init file, so the user's files cannot win.
- `shell/zsh/.zshenv`, `.zprofile`, `.zshrc`, `.zlogin`: each sources the user's counterpart from their `ZDOTDIR` (or `$HOME`) and points `ZDOTDIR` back at the wrapper; `.zlogin` (last) pins `HISTFILE`, sets `SAVEHIST`/`HISTSIZE` when unset or 0, `setopt SHARE_HISTORY`, restores the user's `ZDOTDIR`, and adds the [marks](protocol.md#shell-marks) through `precmd_functions`, `preexec_functions` and `PROMPT_EOL_MARK`.

## On-disk state

```
$CONDUCTOR_PLUGIN_DATA_DIR/             (mode 0700 dirs, 0600 files)
├── layouts/<project>/main.json         the main checkout's layout tree
│   └── worktrees/<worktree>.json       one per worktree
├── shell/<hash>/                       installed integration (local System)
│   ├── bashrc
│   └── zsh/.zshenv .zprofile .zshrc .zlogin
└── history/<project>                   per-project HISTFILE
$HOME/.local/state/code-terminal/       same shell/ and history/ on any other System
```

- The plugin creates the data dir (0700): the boot migration creates its missing parent chain (`plugins/data`) when it moves a legacy store in; otherwise the first layout write or shell install creates it. cc never touches it.
- Project and worktree names become path segments only after `validProjectName` (`lib/shellLaunch.js`): cc's name rule, never `.` or `..`.
- Sessions are memory only.

## Frontend (`frontend/src/`)

| Module | Responsibility |
|---|---|
| `App.tsx` | wiring: projects, tabs, pane and close-tab actions, `showShells`, picker and confirm state, alert |
| `checkout.ts` | `Checkout`, key and label, presence in cc's listing, availability note, running count |
| `route.ts`, `storage.ts` | `?project=&worktree=` read, push (`writeRoute`) and in-place replace (`replaceRoute`), the link's shell (`readShellLink`); `localStorage` under the `code-terminal:` prefix |
| `menu/target.ts` | `readMenuTarget` (the `ccProject`/`ccWorktree` params) and `resolveMenuTarget` (checks them against a listing) |
| `menu/useMenuTarget.ts` | captures the params at first render (before `useTabs`'s mount effect rewrites the URL), re-reads them on `popstate`, validates against a fresh listing, latest target wins; `App` supplies `pick` as `open`. A target whose tab is open is activated synchronously through `activateOpen` (which never adds a tab); `open` is then skipped when the user has left that tab. Any other target is `pending` (seeded at first render, shown as `Opening…`) until the listing decides. `cancel()` is called only from `App`'s user tab actions (tab click, Ctrl/⌘+digit, picker, tab-bar close) and drops a pending target: its listing is still committed but neither opens nor reports |
| `tabs/tabs.ts`, `useTabs.ts` | the tab reducer and its persistence; restore from storage, then the URL; route sync and popstate |
| `link/useShellLink.ts` | looks up the shell a link names and shows it; the param is captured at first render, like the menu's; the latest link wins; `cancel()` from the user's tab actions |
| `popup/Popup.tsx` | the `role="menu"` popup: portal, placement under its opener (followed on resize and scroll), arrow keys, Esc, press outside |
| `tabs/TabBar.tsx`, `TabMenu.tsx` | the tab strip with the count of hidden agent shells, the button for the `cct` dialog, and a tab's menu items |
| `agents/useAgentShells.ts`, `AgentNotice.tsx` | which agent shells no pane shows: the one to announce, dismissals, those of a checkout (only once its layout is known); the notice row |
| `agents/AgentMark.tsx` | the violet chip (`--agent` in `index.css`) |
| `GivenName.tsx` | a shell's name or title inside one of the page's sentences, set apart as one unit |
| `moment.ts` | the page-wide counter that tells which of two things came first |
| `tabs/useTabShortcuts.ts` | Ctrl/⌘+digit on `window` in the capture phase, swallowing the key: xterm turns Ctrl+2…8 into control bytes and stops the event, so a bubbling listener never sees it inside a terminal |
| `picker/CheckoutPicker.tsx` | grouping, filter, availability, live counts |
| `dialog/Modal.tsx`, `ConfirmDialog.tsx` | native `<dialog>` wrapper; the destructive confirm |
| `dialog/killWarning.tsx` | what closing tabs kills, naming agents' shells |
| `dialog/CommandLine.tsx` | a command with its **Copy** button; selects it in place where the clipboard API is missing |
| `cct/CctDialog.tsx` | the `cct` dialog; its content mounts, checks and unmounts with the dialog |
| `cct/address.ts` | pure: cc's base address from the page's URL, `cct`'s refusals, shell quoting |
| `cct/check.ts` | whether `cct` can use the address ([requests](protocol.md#command-line-client)) |
| `cct/choose.ts` | pure: the shell and checkout the commands name |
| `layout/useLayouts.ts` | layouts keyed by checkout: debounced save, flushed on `pagehide` and unmount; `hold`/`release`/`drop` around a close; a change for a checkout without a tab is ignored |
| `sessions/useSessions.ts` | the session poll (a listing older than the newest accepted one is ignored), the set of sessions this page killed, `setAccess` |
| `api.ts` | REST calls; relative URLs; JSON content type on every mutation; layout saves and kills use `keepalive` so they outlive an unload |
| `layout/tree.ts` | pure tree operations (`split`, `close`, `focusAfterClose`, `setRatio`, `updatePane`); validator from `shared/layout.js` |
| `layout/SplitView.tsx` | recursive render; divider drag via CSSOM `flex-basis` |
| `terminal/TerminalPane.tsx` | xterm lifecycle (fit + web-links addons), states, Restart, link tooltip; `onData` runs through the pane's `Modifiers.apply` before `sendInput`; bar keys enter through `term.input` |
| `terminal/PaneHeader.tsx` | the header; every variant is in the DOM and container queries in `index.css` choose by the header's own width |
| `terminal/AccessSwitch.tsx` | the access switch, its menu, and where focus goes after it |
| `terminal/ObserverMenu.tsx` | the observers' button and its menu |
| `popup/useMenuButton.ts` | what a button that opens a menu in the pane's header shares |
| `terminal/useHeldLine.ts` | true once the user's typing at the prompt has kept agents out for `HELD_HINT_DELAY_MS` |
| `terminal/socket.ts` | the attach socket; the shell's origin, access level and whether the user's typing keeps agents out; `sendInput` sends the key message before the bytes; backoff reattach; keeps the connection ID per shell in `sessionStorage` and sends it on each connect, with a takeover only on `reattach`; reports the theme's colours on each connect; asks `GET api/sessions` whether a dropped session still exists |
| `terminal/keyPresses.ts` | `watchKeyPresses`: whether what xterm sends was entered by the user, by the browser event being handled |
| `terminal/queryReplies.ts` | `silenceQueryReplies`: keeps the page's xterm from answering [terminal queries](#who-answers-terminal-queries) |
| `terminal/links.ts` | the link policy for web links and OSC 8 |
| `terminal/keys.ts` | Ctrl+Shift+C/V |
| `terminal/extraKeys.ts` | the bar's catalog (`EXTRA_KEYS`), `keySequence`, pure `applyModifiers`, the `Modifiers` state machine (injectable clock) |
| `terminal/softKeyboard.ts` | `disableTextAssist` on xterm's helper textarea and the touch-input proxy |
| `terminal/touchInput.ts` | `attachTouchInput`: the hidden `<input>` (password, then text) that takes touch typing; mirrors each `input` event to `Terminal.input` as DELs plus the new tail, maps Enter/Backspace/arrows/Tab/Escape/Ctrl-Alt keys, treats a bare 229 keydown/keyup pair as a Backspace (`BARE_GUARD_MS`), pastes through `Terminal.paste`, disables xterm's textarea and relays focus/blur to it; attached from `TerminalPane` by `[touch, opened]` |
| `terminal/touchScroll.ts` | `attachTouchScroll(term, surface)`: sets `touch-action` on the surface (`pinch-zoom`, else `none`) and turns one-finger passive touch drags into `Terminal.scrollLines` (pixel accumulator over the `.xterm-screen` cell height; a second finger ends the gesture); attached to `.pane-body` from `TerminalPane` by `[touch, opened]` |
| `terminal/useTouchDevice.ts` | `(hover: none)` via `useSyncExternalStore` |
| `terminal/ExtraKeysBar.tsx` | the bar; `pointerdown` is prevented so focus stays, the action fires on `click` |
| `terminal/theme.ts` | host tokens → hex via a one-pixel canvas (xterm cannot parse oklch); follows theme flips |

**The access level a pane shows** is the newest information it has, whatever the state of its socket, which can be dead long before it closes:

- `moment()` (`moment.ts`), a counter, stamps every level heard over the socket (`hello`, `access`) and the start of every `GET api/sessions`.
- The level heard last is shown until a listing started after it is accepted; then that listing's `access` is, or no switch when it lacks the shell. A listing started earlier never replaces a level heard. So a wrong level lasts at most until the next good listing that was requested after the last level was heard.
- The answer to `PUT api/sessions/:id/access` sets no level, since it may arrive after a newer one. `setAccess` fetches the listing after it.
- An alert follows a change only when the newest level known is not the chosen one, learned since the change was sent, and the change failed or no listing started after its answer has arrived.

## Tests

| Suite | Where | Run | Notes |
|---|---|---|---|
| backend | `tests/*.test.mjs` | `npm run test:server` | node:test against `tests/fakeCc.mjs` (http + ws stand-in for cc, injected as `conductorUrl`); `tests/helpers.mjs` sets Host/Origin freely |
| agent tools | `tests/{mcp-guard,tools-access,tools-shells,tool-views,shell-wait,shell-type,command-tracker,output-log,keys,query-replies,terminal-colors,worktree-sweep,covered,observers,observer-post,observer-messages,tools-observe,cc-link}.test.mjs` | in the backend suite | `toolHarness` and `callTool` (`tests/helpers.mjs`) send exactly cc's request; `tests/schemaCheck.mjs` checks results against the manifest's `outputSchema`s; clocks are injected |
| shell history | `tests/shell-history.test.mjs` | in the backend suite | real bash and zsh over pipes, temp HOME with hostile dotfiles |
| command completion | `tests/shell-commands.test.mjs`, `tests/shell-hooks.test.mjs` | in the backend suite | real bash and zsh on a pty (`tests/fixtures/ptyBridge.py`, needs `python3`) in the real `Session`; the second compares the screen with the same shell without the integration, under the user's own hooks and options |
| programs | `tests/programs.test.mjs`, `tests/skill-example.test.mjs` | in the backend suite | the tools (`openTools`, `tests/realShells.mjs`) on a real shell and real `more`, vim and top, each skipped when missing; the second runs the code blocks of the shipped skill as written |
| command-line client | `tests/cct.test.mjs`, `tests/cct-attach.test.mjs` | in the backend suite; `TEST_PYTHON=<python>` picks the interpreter | the real `client/cct.py`, in place, through the fake cc's stand-in for cc's proxy (`fake.pluginPort`); `tests/cctTerminal.mjs` runs it on a pty with an `@xterm/headless` terminal that answers what reaches it, and compares `stty -g` before and after |
| frontend | `frontend/src/**/*.test.ts(x)` | `npm run test:web` | vitest + happy-dom; xterm is mocked in `TerminalPane.test.tsx`; `palette.test.ts` pins cc's tokens |
| config, boot, migration | `tests/config.test.mjs`, `tests/migrate-legacy-data-dir.test.mjs`, `tests/migrate-layout-shell-ids.test.mjs`, `tests/boot.test.mjs` | in the backend suite | `loadConfig` rules, the boot-time store move and layout rewrite, and `node server.js` exit/listen behaviour in fixture dirs |
| real cc | `tests/integration/*.test.mjs` | `RUN_REAL_CC=1 npm run test:server` | skipped otherwise; each file boots its own scratch cc |
| visual | `harness/playwright/scenarios/*.mjs` (`split`, `reload`, `history`, `untrusted-output`, `tabs`, `menu`, `mobile`, `replies`, `agents`, `agents-mobile`, `takeover`, `observers`, `observers-mobile`, `cct-dialog`, `cct-dialog-mobile`) | `node harness/playwright/run.mjs [scenario…]` | needs `CC_PROJECTS_ROOT`; a scenario may export `contextOptions`, merged into `newContext` (`mobile`, `agents-mobile`, `observers-mobile` and `cct-dialog-mobile` use a 360×740 touch viewport); `cct-dialog` also needs code-hub under `CC_PROJECTS_ROOT/.plugins`, for its real login proxy; fails on any CSP violation, page error or dialog; screenshots in `harness/playwright/out/` |

- **Pty bridge** (`tests/fixtures/ptyBridge.py`): never blocks on input, since a program that echoes stops reading while its output waits.
- **Real shells** (`tests/realShells.mjs`): bash from PATH; zsh from PATH or from `TEST_ZSH_ROOT`, a directory `sh harness/fetch-zsh.sh <empty dir>` filled (Debian's packages, unpacked, nothing installed). Without a zsh its tests skip; `REQUIRE_ZSH=1` makes that a failure. `TEST_OLD_BASH=<path>` also tests a bash from before 4.4.
- **Phone test page:** `harness/mobile-input/` (own `vite.config.ts`, output `dist/` ignored) is built and published by hand to try soft-keyboard changes on a device; it is not run in CI. `touchInput.test.ts` drives the real `@xterm/xterm` under happy-dom with fake timers and replays steps of a real SwiftKey capture (`frontend/src/terminal/fixtures/swiftkey-capture-log.txt`, parsed by `parseCaptureLog` in `harness/mobile-input/captureLog.ts`, dispatched by `replayStep` in `frontend/src/test/replay.ts`); the scroll page (`scroll.html`) is checked on the device too (`touchScroll.test.ts` spies on `scrollLines` because happy-dom has no layout); the capture page's report is built by `buildReport` (same file, tested in `captureLog.test.ts`).
- **Scratch cc** (`harness/scratch-cc.mjs`): `git clone --no-hardlinks` of `$CC_PROJECTS_ROOT/code-conductor`, checked out at `CC_COMMIT` (which must understand every manifest key the plugin uses: cc rejects unknown top-level keys; it must also support typed plugin tools (`mcp.tools` with `outputSchema`), pass `CONDUCTOR_PLUGIN_DATA_DIR` and accept `act` as a session `mode`; the scratch's value is `scratch.dataDir`), `node_modules` symlinked; started by its `scripts/run-isolated.sh` with a free port, its own root and a temp `HOME` in a sanitized environment; this worktree's tracked and unignored files copied into a fresh repo, built, adopted, enabled and started; projects `alpha` and `beta` created. `createWorktree` makes a worktree through cc's MCP `create_worktree`. `startSession` starts a session through `POST /api/instances`, on cc's `tests/fake-claude.mjs` (`CLAUDE_BIN`), never a real CLI; cc starts it in plan mode unless `mode` says otherwise. `useTool` calls a plugin tool through cc as that session. `addProviderProject` registers a System launched with cc's `referenceProvider.ts` (optionally `--no-pty`). Teardown stops the plugin and kills only the cc pid whose `/proc` cwd and environment prove it is the scratch one (or, once cc is gone, the plugin process group whose cwd is the scratch copy). `KEEP_SCRATCH=1` keeps the temp dir.
- **Manifest:** `tests/manifest.test.mjs` pins `menuItems`, that the `claudePlugin` directory and its skills are well formed, and that the declared tools are the ones the backend runs; the real-cc test `tests/integration/local.test.mjs` has cc's own validator accept the manifest. The `menu` scenario clicks cc's real row menus and checks the frame is not reloaded.
- **Shells between scenarios:** `run.mjs` closes every shell after each scenario, since they share one scratch cc and its limit on open terminals.
- **Agent scenarios:** `harness/playwright/agents.mjs` measures the header against the design's widths (`assertVariant`) and computes contrast from the painted colours.
- **Mutation:** `harness/mutation/` routes cover `tests/**/*.test.mjs` and `frontend/src/**/*.test.ts(x)`; the real-cc files skip there.
