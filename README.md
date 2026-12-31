# Code Terminal

A [code-conductor](https://github.com/UnmanagedCode/code-conductor) (cc) plugin: in-browser terminals grouped by project, on the System each project lives on — this machine or a remote one.

## What it does

- A tab bar with one tab per checkout (a project's main checkout or a worktree), and a picker that lists cc's projects by workspace with availability and running-shell counts.
- Split panes (side by side, stacked), draggable dividers, a layout saved per checkout.
- xterm.js terminals with 256-colour and truecolor, full-screen programs, safe link handling and clipboard keys.
- Per-project shell history for bash and zsh, shared live between a project's shells.
- Shells live in the plugin backend: a browser reload reattaches and replays screen and scrollback.
- "Open terminal" in cc's project and worktree `⋮` menus opens (or reuses) that checkout's tab.
- On touch devices, an extra-keys bar (Esc, Tab, one-shot/lockable Ctrl and Alt, arrows, a few symbols) under each pane, and a hidden touch input that takes the typing so soft keyboards do not suggest, autocorrect, auto-space or capitalize.
- cc agents open, read and type into shells through MCP tools, within the access level each shell has: [docs/agent-shells.md](docs/agent-shells.md).
- A switch in each pane's header sets what agents may do with that shell, and a notice tells when an agent opened one.
- `cct`, one downloadable Python file, attaches to these shells from an ordinary terminal: [docs/features.md](docs/features.md#from-an-ordinary-terminal).
- Ships a skill that tells cc agents when and how to share a shell with the user.
- Projects on a System without terminal support are shown disabled with cc's reason.

Details: [docs/features.md](docs/features.md).

## Technical overview

- **Stack:** Node (ESM, `>=22.12`) + Express + `ws` + `@xterm/headless` backend; Vite + React + TypeScript + `@xterm/xterm` frontend.
- **Manifest:** `conductor.plugin.json` (`id` `code-terminal`, `pluginApi` 1, health path `/api/health`, `menuItems`, `mcp` tools).
- **Terminals:** the backend opens each one through cc's `GET /api/terminal` WebSocket and keeps a headless mirror of it for reattach; installs its shell integration through cc's `POST /api/exec`.
- **Serving:** `server.js` listens on `127.0.0.1:$PORT` (default 4000), serves an allowlist of files from `frontend/dist`, and sends a CSP and `nosniff` on every response.
- **Security:** every upgrade and every `/api/*` request except `GET /api/health` and `/api/mcp` passes an Origin/Host guard that refuses cross-site reads and mutations and any request naming the backend's own port (a direct dial, or DNS rebinding onto that port); mutations need a JSON content type. The tool endpoint `/api/mcp` has its own guard, which admits calls of the shape cc sends (no Origin, the backend's own loopback address as Host, JSON); a local process can make the same call. Health and static files, `/cct.py` among them, are unguarded. See [docs/protocol.md](docs/protocol.md#request-guard).
- **Data:** `$CONDUCTOR_PLUGIN_DATA_DIR` (cc sets it to `<PROJECTS_ROOT>/.code-conductor/plugins/data/code-terminal`; layouts, history, shell integration); on other Systems `$HOME/.local/state/code-terminal/`.
- **Host contract:** `index.html` (served at `/plugins/code-terminal/`) loads `../../pluginBridge.js` and `../../pluginTheme.css`, so they resolve under whatever URL prefix cc is served at; all other URLs are relative; route state in `?project=<name>[&worktree=<name>]`, and `&shell=<id>` in a link shows that shell (cc's menu sends `?ccProject=&ccWorktree=`, replaced by that route); open tabs in `localStorage` (`code-terminal:tabs`); width capped by `var(--cc-session-width, none)`; `frontend/src/cc-theme-fallback.css` keeps the page legible standalone. Observing a shell (`observe_shell`) needs a cc whose `send_prompt` accepts `plugin`; an older cc refuses every message to an observer, which the backend logs and retries.

```
conductor.plugin.json   plugin manifest
claude/                 Claude Code plugin cc loads into sessions (the shared-terminals skill)
server.js               backend wiring
lib/                    backend modules (guard, cc client, sessions, probe, shell launch, layouts, api, ws, agent tools)
client/                 cct.py, the command-line client, served as /cct.py
shell/                  shell integration installed on each System (install.sh, bashrc, zsh/)
shared/                 layout validator, terminal limits and input rules shared by backend and frontend
frontend/               Vite app; src/**/*.test.ts(x) are Vitest tests
tests/                  backend tests (node --test) with a fake cc; tests/integration/ need a real cc
harness/scratch-cc.mjs  throwaway isolated cc for real-cc tests and Playwright
harness/mutation/       mutation-verification config (see its README)
harness/playwright/     visual scenarios over the shared code-playwright
docs/                   features, protocol, architecture, agent shells
.code-conductor/        post-worktree-create hook (links the out-of-tree .wiki)
```

Internals: [docs/architecture.md](docs/architecture.md).

## Commands

| Command | Does |
|---|---|
| `npm install` | installs deps and builds `frontend/dist` (the `prepare` script) |
| `npm run prepare` | rebuild the UI only |
| `npm start` | run the backend (`PORT=<port>`; without `CONDUCTOR_URL` it runs standalone; with it, `CONDUCTOR_PLUGIN_DATA_DIR` is required) |
| `npm run dev` | Vite dev server, proxying `/api` (WebSockets included) to the backend |
| `npm run typecheck` | `tsc -p frontend` |
| `npm test` | backend (`node --test "tests/**/*.test.mjs"`) then frontend (`vitest run --config frontend/vitest.config.ts`) |
| `d=$(mktemp -d) && sh harness/fetch-zsh.sh "$d"`, then `TEST_ZSH_ROOT="$d" REQUIRE_ZSH=1 npm run test:server` | also tests a real zsh on a Debian host that has none; installs nothing |
| `TEST_PYTHON=<python> node --test tests/cct.test.mjs tests/cct-attach.test.mjs` | tests the command-line client on another Python (3.9 is the oldest it supports) |
| `RUN_REAL_CC=1 npm run test:server` | also runs `tests/integration/` against scratch ccs (needs `CC_PROJECTS_ROOT`) |
| `node harness/playwright/run.mjs [split\|reload\|history\|untrusted-output\|tabs\|menu\|mobile\|replies\|agents\|agents-mobile\|takeover\|observers\|observers-mobile\|cct-dialog\|cct-dialog-mobile]` | visual scenarios against a scratch cc; screenshots in `harness/playwright/out/` |
| `node harness/playwright/screenshot.mjs [out.png]` | screenshot of the standalone page |
| `npx vite build --config harness/mobile-input/vite.config.ts` | builds the phone test page into `harness/mobile-input/dist/` |

## Verification harnesses

All need `CC_PROJECTS_ROOT` exported when run outside a cc-spawned shell.

- **Mutation:** `node "$CC_PROJECTS_ROOT/.plugins/code-mutant/mutate.mjs" baseline` — see [harness/mutation/README.md](harness/mutation/README.md).
- **Real cc / visual:** both use `harness/scratch-cc.mjs`, which never touches the user's own cc — see [docs/architecture.md](docs/architecture.md#tests).

## Known limitations

- On a touch device a hardware keyboard sends only Enter, Backspace, arrows, Tab, Escape and Ctrl/Alt plus a character, the keyboard's spacebar swipe moves the shell cursor (it sends arrow keys), and password managers such as Bitwarden may still offer a suggestion on the empty input; the single-tap Backspace workaround is tuned to SwiftKey on one Android device (shift, ?123/ABC, emoji and the spacebar swipe are verified not to delete; any other keyboard key that emits a bare 229 key pair, such as the globe/IME switch, voice input, GIF, clipboard, settings or hide-keyboard keys, or another keyboard app, would delete one character) and iOS is untested.
- Ctrl/⌘+1…9 switch tabs only while focus is inside the plugin's frame, and never reach the shell.
- Browsers that ignore `interactive-widget=resizes-content` (iOS Safari) overlay the soft keyboard instead of resizing the page, so it can cover the extra-keys bar.
- Agents are held back from typing only while the user types at the shell's own prompt, not inside programs or over SSH: [the user-line rule](docs/agent-shells.md#the-user-line-rule).
- Access levels are lost, with the shells, when the plugin backend restarts.
- [Observations](docs/observing.md) are lost when the plugin backend restarts.
- Access levels guide cooperating agents; they do not stop hostile local code, which can call the tool endpoint as any session or the access route with a forged `Origin`.
- Shells do not survive a restart of the plugin backend, of cc, or of a remote System's provider: their panes show `ended` with **Restart**.
- bash runs as an interactive shell that loads the login files itself, not as `bash -l` (a login bash never reads an init file, which per-project history needs).
- Agents can wait for a command's exit code only in bash 4.4+ and zsh 4.3.17+, and no longer once a re-sourced startup file replaces `PROMPT_COMMAND`: [command completion](docs/agent-shells.md#command-completion).
- The history guarantees cover bash and zsh only; another login shell gets `HISTFILE` and may ignore it.
- The 16 standard ANSI colours are xterm's defaults, which can be hard to read on the light theme.
- One client per shell, a page or `cct`. A duplicated browser tab takes the shells from the original without asking: [docs/features.md](docs/features.md#session-states).
- A proxy in front of cc whose public port equals the backend's listen port (e.g. a code-hub LAN relay) is refused by the request guard.
- DNS rebinding onto **cc's** port is not stopped: such a page reaches the plugin through cc's proxy exactly as a visit to cc does. The gap is inherited from cc, whose API has no authentication either.
