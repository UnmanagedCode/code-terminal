# Protocol

> See also: [README](../README.md) · [features](features.md) · [architecture](architecture.md) · [agent shells](agent-shells.md)

The plugin backend's own surface (REST, one WebSocket, and the tool endpoint cc calls), the rules every request passes, and what the backend sends code-conductor (cc).

## Request guard

`requestRefusal` (`lib/requestGuard.js`) runs on every WebSocket upgrade and every `/api/*` request except `GET /api/health` and `/api/mcp`, which has [its own rule](#tool-calls).

| Rule | Applies to | Refusal |
|---|---|---|
| `Origin` present | upgrades; `POST`/`PUT`/`DELETE` | 403 |
| `Origin` parses to an `http:`/`https:` URL whose `.origin` equals the header exactly (no path, no userinfo, not `null`) | whenever `Origin` is present | 403 |
| `Host` parses as a bare `host[:port]` under Origin's scheme (`http:` when there is no Origin): no userinfo, path, query or fragment | always | 403 |
| `Host` equals `Origin` by host and port (lowercased, default port dropped, scheme ignored — `https://pub` matches Host `pub`) | whenever `Origin` is present | 403 |
| `Host`'s port (default port when absent) is not the backend's own listen port | always | 403 |
| `Content-Type` is `application/json` (checked on the header, body or not) | `POST`/`PUT`/`DELETE` | 415 |

- Behind cc's `/plugins/code-terminal/` proxy and every code-hub mode, `Host` and `Origin` arrive unchanged, so `Host` names the proxy's port. Only a direct dial, or a page DNS-rebound onto the backend's own port, names the backend's port.
- A client outside the browser passes by sending the pair a browser would for the address it connects to (`Endpoint`, `client/cct.py`): through a tunnel, that of the tunnel's local end.
- **What the guard covers:** a cross-site page (its Origin does not match Host), a cross-site form or `no-cors` post (no JSON content type, or no Origin), a direct dial of the backend, and DNS rebinding onto the backend's own port.
- **What it does not cover:** DNS rebinding onto **cc's** port. A page whose name rebinds to cc's address reaches the plugin through cc's proxy with a matching `Host`/`Origin` pair (`evil.test:<cc-port>` on both), byte-identical to a legitimate visit to cc, and passes. That gap is cc's: cc's own API has no authentication and the same exposure.
- An upgrade refusal is a raw `403` (or `404`) with the CSP and `nosniff` headers and no body, before any WebSocket handshake.
- HTTP refusals are JSON: `{code: 'REQUEST_REFUSED' | 'UNSUPPORTED_MEDIA_TYPE', error}`.
- **Standalone** (no `CONDUCTOR_URL`): every `/api/*` route but health answers `503 {code: 'HOST_UNAVAILABLE'}` before the guard runs.

## Tool calls

`POST /api/mcp` is the manifest's `mcp.endpoint`: cc calls it directly, not through its proxy, once per tool call. The tools: [agent shells](agent-shells.md#tools).

- **Guard** (`toolCallRefusal`, `lib/requestGuard.js`), all of: `POST`; no `Origin` header at all; `Host` exactly `127.0.0.1:<own port>`; JSON content type.

| Caller | Fails on |
|---|---|
| a cross-site page | `Origin`, which browsers send on every `POST` |
| a page behind cc's proxy | `Host`, which names cc's port |
| a DNS-rebound page | `Host`, which names its own host |

- Not covered: another local process. It can send exactly cc's request and claim any session id.
- **Request:** `{tool, arguments, caller: {sessionId, project}, format: 'text' | 'json'}`.
- **Answer:** `200` for every well-formed call: `{structured}` (`json`), `{text}` (`text`), or the refusal `{error, code, details?}`.
- **Transport errors** (`{code, error}`): `403 REQUEST_REFUSED`, `415 UNSUPPORTED_MEDIA_TYPE`, `400 INVALID_ARGUMENT` (not JSON, or another shape), `413 INVALID_ARGUMENT` (over `BODY_LIMIT`, `lib/mcpRoute.js`), `503 HOST_UNAVAILABLE` (standalone).
- When cc hangs up (its deadline, or the caller went away), the call is aborted.

## REST

All under the plugin root (`/plugins/code-terminal/` inside cc). Bodies are JSON; errors are `{code, error}`.

| Method + path | Body | Success | Refusals |
|---|---|---|---|
| `GET /api/health` | — | `200 {ok: true}` | — |
| `GET /api/projects` | — | `200 {projects: [{name, path, system, remoteId, workspace, worktrees: [{name, path, branch}], terminal}]}` | cc's refusal passed through |
| `GET /api/sessions` | — | `200 {sessions: [{id, ordinal, project, worktree, state, title, access, openedBy, name, observers}]}` | — |
| `POST /api/sessions` | `{project, worktree, cols, rows}` | `201 {id}` | `400 INVALID_ARGUMENT`; `SHELL_SETUP_FAILED`; cc's terminal refusals with cc's status, code and error |
| `PUT /api/sessions/:id/access` | `{access}` | `200 {access}` | `400 INVALID_ARGUMENT`; `404 SESSION_UNKNOWN` |
| `DELETE /api/sessions/:id` | — | `204` | `404 SESSION_UNKNOWN` |
| `DELETE /api/sessions/:id/observers/:observer` | — | `204` | `404 SESSION_UNKNOWN`; `404 OBSERVER_UNKNOWN` |
| `GET /api/layouts/:project[?worktree=<name>]` | — | `200 {tree}` (`null` = none saved) | `400 INVALID_ARGUMENT` (unusable name) |
| `PUT /api/layouts/:project[?worktree=<name>]` | `{tree}` | `204` | `400 INVALID_ARGUMENT`, `400 INVALID_LAYOUT`, `413 LAYOUT_TOO_LARGE` |
| `DELETE /api/checkouts/:project[?worktree=<name>]` | — | `204` | `400 INVALID_ARGUMENT` |

- `projects` lists cc's `GET /api/projects` rows minus `degraded` ones; `worktrees[].name` is cc's `worktreeName`; `workspace` is the row's workspace name or `null`.
- A **checkout** is `:project` plus an optional `?worktree=`; absent means the main checkout. Both names must pass `validProjectName`; an empty or repeated `worktree` is `400 INVALID_ARGUMENT`.
- `DELETE /api/checkouts/...` kills every session of exactly that checkout (`manager.killCheckout`) and removes its layout; it succeeds when there is nothing to kill.
- `terminal` is the pty probe's verdict for the row's `(system, remoteId)` ([architecture](architecture.md#pty-probe)):

| `state` | Fields | Meaning |
|---|---|---|
| `available` | — | a terminal opened there |
| `unavailable` | `code`, `reason` | cc refused with 501 (`SYSTEM_NO_PTY`, `PTY_UNAVAILABLE`, …); `reason` is cc's own text, naming the provider |
| `unreachable` | `code`, `reason` | cc refused with 502, or the row carries cc's `systemUnreachable` (then `code` is `null`) |
| `unknown` | `code`, `reason` | any other refusal; not cached |

- `POST /api/sessions` validation: `project` matches cc's project-name rule (`validProjectName`, `lib/shellLaunch.js`); `worktree` is a non-empty string or `null` (main checkout); `cols`/`rows` integers in `1..PTY_DIM_MAX` (`lib/session.js`).
- `state` is one of `{kind: 'running'}`, `{kind: 'exited', code, signal}`, `{kind: 'failed', code, error}`, `{kind: 'ended'}`.
- `observers` lists who [observes](observing.md) the shell, `{id, label, paused}`: `id` is the cc `sessionId`, `paused` that the terminal waits for it. The `DELETE` above is the user stopping one.
- `ordinal` numbers a project's shells 1, 2, … in creation order; a number is not reused while the backend runs.
- `title` is the program's last OSC 0/2 title, capped at `TITLE_MAX_CHARS` (`shared/terminal.js`); the page clamps titles it reads from the stream the same way.
- `access` is one of `ACCESS_LEVELS` (`shared/terminal.js`); `openedBy` is `user` or `agent` (always `user` for `POST /api/sessions`); `name` is the name an agent gave the shell it opened, else `null`.
- The plugin's own refusals around cc:

| Status | `code` | When |
|---|---|---|
| 502 | `HOST_UNREACHABLE` | cc did not answer at all |
| 504 | `HOST_TIMEOUT` | cc did not answer a REST call, or did not open a terminal, before the deadline (`lib/ccClient.js`) |
| 502 | `HOST_BAD_RESPONSE` | cc's answer was not JSON |
| cc's or 502 | `SHELL_SETUP_FAILED` | the shell-integration install on the target failed; `error` carries the installer's stderr |

### Command-line client

`GET /cct.py` answers with `client/cct.py`, whole, as `text/x-python`. No guard, like the other static files.

The page's [`cct` dialog](features.md#the-cct-dialog) sends `GET api/sessions` and `GET cct.py` with `credentials: 'omit'`, `redirect: 'manual'` and `cache: 'no-store'`, as a program without the browser's login would (`frontend/src/cct/check.ts`):

| Answer | Means |
|---|---|
| either is 401, 403 or a redirect | a login stands in the way |
| `api/sessions` is JSON with a `sessions` array, and `cct.py` is ok | `cct` can use the address; the served file's `DEFAULT_ENDPOINT` line decides whether commands name it |
| anything else | unknown |

Neither is sent from a page that is not on `http:`, or whose base address has `/plugins/` in it: `cct` refuses both.

### Layouts

`tree` is `null` or a node; the shape rules are `validateLayout` (`shared/layout.js`), shared by backend and frontend.

| Node | Keys (exactly) | Rules |
|---|---|---|
| pane | `kind: 'pane'`, `id`, `sessionId` | `id` 1–64 of `[A-Za-z0-9_-]`, unique in the tree; `sessionId` a shell id or `null` |
| split | `kind: 'split'`, `dir`, `ratio`, `a`, `b` | `dir` `row` (side by side) or `col` (stacked); `ratio` in `RATIO_MIN..RATIO_MAX`; `a`, `b` nodes |

- **Shell id:** 8 lower-case hex characters (`SHELL_ID_RE`, `shared/layout.js`), random and unique among the backend's shells, ended ones included. It is a name, not a secret: `GET /api/sessions` lists them all, and what guards a shell is the [request guard](#request-guard), and for agents their [scope and the shell's access level](agent-shells.md#access).
- A layout belongs to one checkout; the checkout (tab) decides where a pane's shell runs.
- The serialized tree is capped at `LAYOUT_MAX_BYTES`; validation is iterative, so depth is bounded only by that cap.

## UI route

The page's query string names the active tab: `?project=<name>` is that project's main checkout, `?project=<name>&worktree=<name>` one of its worktrees. No `project` means no active tab. Links in tool results add `&shell=<session id>`.

### Shell link

- Read on load and on every `popstate`. A URL with a non-empty `shell` opens no checkout from its `project` and `worktree`: the checkout comes from the shell's row in a fresh `GET api/sessions`.
- The value is only compared with the listed ids; it goes into no request and no message.
- The URL is replaced (not pushed) with the active tab's route before the lookup, so Back never repeats a link and the same link works again.
- An unknown shell, or a failed listing, shows an alert and changes no tab, layout or focus.
- The latest link wins. A link and a [menu target](#menu-route) replace each other while still pending.

### Menu route

The manifest's `menuItems` (`Open terminal`, scopes `project` and `worktree`, path `/`) make cc open the page with other params; the rules for `menuItems` are in code-conductor's `docs/plugins.md`.

| Param | Meaning |
|---|---|
| `ccProject` | project name (form-urlencoded); required |
| `ccWorktree` | worktree name; absent at project scope (an empty value means the main checkout) |

- Read on load and on every `popstate` (cc's navigate sends one); the page needs no reload.
- Untrusted: validated against a fresh `GET api/projects` before any other request is built; an unknown name shows the alert and changes no tab.
- The URL is replaced (not pushed) with the `?project=&worktree=` route of the active tab before validation.

## Session I/O — `GET /api/sessions/:id/io?cols=N&rows=N` (WebSocket)

- Order: request guard → path match → session lookup (unknown id → raw `404` before the upgrade) → attach.
- `cols`/`rows` (optional) resize the session on attach when valid.
- `connection=<id>` (optional): the client's last connection ID for this shell, from `hello`.
- `takeover=1` (optional): take the shell from whoever has it. No other value counts.
- At most one client per session. Who gets it:

| Connects with | nobody connected | own ID active | another active |
|---|---|---|---|
| its last ID | attach | attach | refuse |
| no ID | attach | — | refuse |
| takeover | attach | attach | attach |

- **Attach:** the previous client, if any, gets `{type: 'detached'}` and is closed with `4000`.
- **Refusal:** the upgrade succeeds (`101`), then the backend sends `{type: 'detached'}` and closes with `4000`, without a `hello`. The client that has the shell notices nothing; `cols`/`rows` and whatever the refused client sends are ignored.
- **Connection ID:** a client that is let in with the current ID and no takeover keeps it; every other attach gets a new one. The backend keeps the ID after its client disconnected.
- A client's largest message is `BROWSER_MAX_PAYLOAD_BYTES` (`lib/wsGateway.js`).

The client is the page or [`cct`](features.md#from-an-ordinary-terminal); the backend does not tell them apart.

**Backend → client**

| Message | When |
|---|---|
| text `{type: 'hello', state, title, scrollback, access, openedBy, name, userLine, connection, observers}` | first, on attach; the client resets its terminal. `connection` is this connection's ID |
| binary | the serialized screen and scrollback (in chunks), then live output |
| text `{type: 'state', state}` | the session's state changed (exit, failure, end) |
| text `{type: 'access', access}` | the shell's access level changed |
| text `{type: 'observers', observers}` | who observes the shell, or who it waits for, changed; `observers` as in [REST](#rest) |
| text `{type: 'userLine', open}` | the user's typing [starts or stops](agent-shells.md#the-user-line-rule) keeping agents out: `open` is a boolean and all it tells. `hello`'s `userLine` is the value at attach |
| text `{type: 'detached'}` | another connection has the shell: it took it from this one, or this one is refused |

**Client → backend**

| Message | Handling |
|---|---|
| binary | input bytes; split into messages of at most `UPSTREAM_MAX_MESSAGE_BYTES` before cc; dropped once the session is not running |
| text `{type: 'resize', cols, rows}` | exactly these keys, integers in `1..PTY_DIM_MAX`; resizes mirror and program |
| text `{type: 'colors', foreground, background, cursor}` | exactly these keys, each `#rrggbb` or `#rrggbbaa`; the colours the backend reports to programs. The page sends it first on every connect and on every theme change; `cct` never does |
| text `{type: 'key'}` | the user pressed a key or pasted; the bytes follow as binary. Not sent for mouse and focus reports. The page goes by the browser event; `cct` by the bytes (`REPORT`, `client/cct.py`), which works because no query reaches its terminal, so no reply can come |
| any other text | dropped and logged, never forwarded (an invalid resize would make cc kill the program) |

| Close code | Meaning |
|---|---|
| `4000` (`CLOSE_DETACHED`) | another connection has the shell; the page shows **Reattach here** and does not retry |
| `4001` (`CLOSE_KILLED`) | the session was deleted |

- **The end of the output:** the backend answers a client's Close only after everything it had to send. `cct` sends one when the state is no longer `running` and `hello` has come, and draws until the answer.
- Nothing is dropped: a client whose unsent output passes `CLIENT_HIGH_WATER_BYTES` pauses cc's terminal until it drains; input backed up toward cc pauses the client's socket.

## Shell marks

The shell integration (`shell/bashrc`, `shell/zsh/.zlogin`) prints private OSC sequences into the output: `ESC ] 7717 ; <id> ; <body> BEL`. The backend reads them ([command completion](agent-shells.md#command-completion)) and passes them on; xterm ignores them.

| Body | Meaning |
|---|---|
| `C` | a command line starts running |
| `E` | its output ends here (zsh only, before the shell's end-of-line mark) |
| `P;<status>;<more>` | the prompt hook runs: the shell's `$?`, and `1` when input is already waiting, else `0` |
| `U`, with id `0` | this shell cannot report commands |

- `<id>`: random digits and the shell's pid, made at shell start. The first `P` sets the shell's id; marks with another id are ignored.
- Accepted form: `MARK` in `lib/commandTracker.js`, ended by BEL.
- A line that runs nothing prints a `P` without a `C`; a bash line with a failed `!` expansion, and a line that leaves a quote or block open, print none.

## What the backend sends cc

- **Terminal:** `GET $CONDUCTOR_URL/api/terminal?spec=…`, dialled with **no `Origin`** (cc refuses any). `buildSpec` (`lib/shellLaunch.js`) makes the spec: paths and names, never secrets, since the request line may be logged.

| Shell | `argv` | `env` |
|---|---|---|
| bash | `[shell, '--init-file', <dir>/bashrc, '-i']` | `HISTFILE`, `CODE_TERMINAL_HISTFILE`, `COLORTERM` |
| zsh | `[shell, '-l']` | the above + `ZDOTDIR=<dir>/zsh` |
| other | absent (cc's default login shell) | `HISTFILE`, `CODE_TERMINAL_HISTFILE`, `COLORTERM` |

  `term` is `xterm-256color`; `COLORTERM` is `truecolor`.
- **Pty probe:** `{project, argv: ['sh', '-c', 'exit 0'], cols: 1, rows: 1}`, closed as soon as it opens.
- **Shell setup:** one `POST $CONDUCTOR_URL/api/exec` per `(system, remoteId)`: `{project, argv: ['sh', '-c', <shell/install.sh>, 'sh', <base>, <hash>, <file>, <content>, …], timeoutMs}`. The installer rides argv (no stdin staging) and prints `shell=`, `home=`, `base=` lines.
- **Placement:** `GET $CONDUCTOR_URL/api/projects/:name/location` before each open (no git work); `GET $CONDUCTOR_URL/api/projects` for the listing.
- **Tool calls:** `GET $CONDUCTOR_URL/api/instances` on every call, to resolve the caller, with its own deadline (`LOOKUP_TIMEOUT_MS`, `lib/ccClient.js`); `GET $CONDUCTOR_URL/api/projects/:name/worktrees` before an agent opens a shell in a worktree, and in the [worktree sweep](architecture.md#worktree-sweep).
- **[Observing](observing.md)**, only then:
  - `GET $CONDUCTOR_URL/ws` (WebSocket, no `Origin`): on each `{t: 'instances'}` and each connect the backend refetches `GET api/instances`.
  - `POST $CONDUCTOR_URL/mcp/tools/send_prompt` with `{sessionId, text, plugin}`, `plugin` being the plugin's id. A refusal comes as `200` with a `code`, or an HTTP error status.
  - `GET $CONDUCTOR_URL/api/settings/models`, for whether a session's model takes a message during a turn.
- cc's terminal closing with **1006** and no message (cc exited) → `ended`; `exit` → `exited`; `failed` → `failed`.

## CSP

`CSP` (`lib/securityHeaders.js`) plus `X-Content-Type-Options: nosniff` on every response: static files, 404, 503, errors, API refusals, upgrade refusals, and requests node's parser rejects (`clientError`).

- `style-src-elem 'self' 'unsafe-inline'` and `style-src-attr 'unsafe-inline'` are xterm.js's: it renders through a `<style>` element and style attributes, with no nonce hook. The app never emits a style from terminal or cc content.
- `script-src 'self'` only; `form-action 'none'`; `frame-ancestors 'self'`.
