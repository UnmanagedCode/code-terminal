# Features

> See also: [README](../README.md) · [observing](observing.md) · [protocol](protocol.md) · [architecture](architecture.md) · [agent shells](agent-shells.md)

## Layout of the page

- **Tab bar** — one tab per open checkout, over the whole width. **+** (`Open checkout`) opens the picker. At the far end, the terminal icon (`Use these shells from your own terminal`) opens the [`cct` dialog](#the-cct-dialog).
- **Workspace** — the active tab's split layout. Width capped by cc's session width (`--cc-session-width`).

## Tabs

- A tab is one **checkout**: a project's main checkout, or one of its worktrees. Its label is `<project>` or `<project>/<worktree>`; each tab has its own split layout, and every shell in it runs in that checkout.
- Per tab: a `⋮` actions button (`Actions for <label>`; a right-click on the tab opens the same menu) and `×` (`Close <label>`).
- **Menu:** **Show N agent shells** (only when [agents opened some](#shells-agents-opened) no pane shows), **Close**, **Close others** (only with more than one tab), **Copy name** (the label, to the clipboard). Arrow keys move, Esc closes.
- Menus stay under their button when the page resizes or scrolls, as it does when a soft keyboard goes away, and always lie inside the page.
- **Closing a tab** (×, menu, **Close others**, the gone banner's **Close tab**):
  - the page asks the backend for the running shells of the target checkouts; when there are any (or the count cannot be fetched), a dialog says how many will be killed and names those agents opened — **Cancel** sends nothing, **Kill shells and close** proceeds;
  - the backend then kills every shell of the checkout (including ones the page does not list) and deletes its saved layout; the tab goes away only after that succeeded, else it stays and the error is shown;
  - a shell that finishes opening after its tab closed is killed at once.
- **Shortcuts:** Ctrl/⌘+1…8 activate that tab, Ctrl/⌘+9 the last. They work while focus is inside the page, including inside a terminal, and the key never reaches the shell. Not handled while a dialog is open.
- **Persistence:** the open tabs and the active one are kept per browser (`localStorage`, key `code-terminal:tabs`); layouts and shells live on the backend. The active tab is mirrored into the URL: `?project=<name>` (main checkout) or `?project=<name>&worktree=<name>`. Opening such a URL adds or activates that tab; browser back/forward do the same. Restoring tabs never starts a shell. A click from cc's row menu arrives as `?ccProject=` params and is replaced in place by this route, so a reload or Back never repeats it.
- **Gone checkout:** when cc's project list no longer has the tab's project or worktree, its tab is struck through and a banner above the layout says so, with **Close tab**. Your shells keep running until the tab is closed; shells agents opened in a deleted worktree close by themselves. New shell, split and Restart show cc's refusal.
- **Your shells no pane shows** (a layout save was lost, or another browser's older layout overwrote this one): a banner "N shells in this checkout are not in this layout" with **Show**, which gives each a pane beside the focused one. Never automatic: the layout is the user's. **Show** takes no shell from another window: such a pane shows **Reattach here**.

## Open from code-conductor

- cc's sidebar adds **Open terminal** to the `⋮` menu of every project row and every worktree row, in a group labelled with the plugin's name. A project row opens its main checkout; a worktree row opens that worktree.
- It behaves like choosing the checkout in the picker:
  - the checkout's tab is opened, or selected when it is already open (never duplicated);
  - a checkout with no saved layout gets one shell; one with a layout shows it and gets no new shell;
  - when the project's System cannot run terminals, the tab opens with no shell and shows cc's reason.
- An already-open page retargets in place: the frame is not reloaded.
- An already-open checkout's tab is selected immediately; the fresh list check runs behind it. Once that check shows cc no longer lists the checkout, the gone banner and the alert appear.
- A checkout that is not open shows `Opening <label>…` in place of the layout until the check finishes. The previous tab's panes are not shown, so typing cannot reach them. A freshly loaded frame starts this way.
- Selecting a tab (click or Ctrl/⌘+digit), picking from the picker, or closing a tab from the tab bar while `Opening…` is shown cancels the request: that tab shows at once, and the menu's checkout is not opened later and raises no alert. Browser Back/Forward does not cancel.
- A late check never pulls you away from a tab you chose.
- The name cc sends is checked against a freshly fetched project list first. An unknown project or worktree, a missing project, or a failed fetch shows the alert (the name as plain text) and leaves the open tabs and the active tab as they were; nothing is requested for it.

## Checkout picker

- Opened by **+** or **Open a checkout**; the project list is reloaded each time it opens.
- Projects grouped by workspace (alphabetical, **No workspace** last), alphabetical within; the filter box matches a project or workspace name, case-insensitively.
- Per project: a chevron (`Show checkouts of <project>`) listing **(main checkout)** and each worktree with its branch; the name button opens the main checkout. A project on another System carries a `<system> · <remoteId>` badge.
- **Running count:** a `N running` badge on each checkout with running shells, counting only that exact checkout; absent at 0.
- **Availability:** a project whose System has no pty is disabled with cc's own reason (its name and chevron); "System unreachable: …" and "Terminals may not open: …" stay enabled, so the user can retry.
- Picking a checkout opens its tab (or activates it when open). When it has no shells yet and terminals can open, one shell is started.
- A failed listing shows the message and **Retry**.

## Workspace

- No tab open: "No checkout open." and **Open a checkout**.
- Empty layout with agent shells: "No shell shown in <label>. Agents opened N here.", **Show** and **New shell**.
- Empty layout: "No shells in <label> yet." and **New shell** — disabled with cc's reason when the System has no pty, and while the checkout's first shell is being created.
- Layouts persist per checkout on the backend, so the arrangement survives a reload or another browser. A change still waiting to be saved (a closed pane, a dragged divider) is sent when the page is hidden or reloaded.
- Inactive tabs are unmounted: switching back reattaches each pane and replays its screen.

## Panes

- Header: the program's title (as text) or else the tab's label, after the [mark and name](#shells-agents-opened) of a shell an agent opened; the [access switch](#the-access-switch); and three buttons: **Split side by side**, **Split stacked**, **Close shell**.
- A split opens a new shell in the tab's checkout. **Close** kills the shell (after asking, when it runs and an agent opened it); its sibling takes the space and focus moves there.
- A narrow header shortens the name first, then drops words and at last the split buttons (sooner in an observed shell); the [observers' button](#who-observes-a-shell), the switch and **Close shell** always stay, and so does the mark except in the very narrowest observed header. With both the observers' button and the [hint](#the-access-switch) that agents cannot type, long labels give way at wider headers and the hint goes earlier. Its height never changes, so nothing in it resizes the program.
- Dividers drag with the pointer, or move with the arrow keys when focused; ratios are clamped so no pane vanishes.
- The terminal's size follows the pane: every resize reaches the program (`stty size` matches the pane).

## Session states

| Shown | Meaning | Action |
|---|---|---|
| (nothing) | running | — |
| `reconnecting…` | the socket dropped; the backend still has the shell | reattaches by itself |
| `this shell is open in another window` | another window or `cct` has the shell: it took it, or had it when this pane attached | **Reattach here** |
| `exited (code N)` / `exited (signal SIG…)` | the program ended | **Restart** |
| `failed: <error>` | cc lost the terminal (e.g. its provider died) | **Restart** |
| `ended` | the shell is gone: cc or the plugin restarted, or the session was killed | **Restart** |

- **Restart** opens a new shell in the same checkout, in the same pane.
- **Reload** keeps shells: each pane reattaches and replays its screen and scrollback (up to `SCROLLBACK_LINES`, `lib/session.js`), including a full-screen program's alternate screen and modes such as bracketed paste.
- **One client per shell:** only **Reattach here** and `cct attach` take a shell from whoever has it. A pane that reconnects, a reload, a tab switch and a return to cc's view get back the shell this browser tab had; if another window or `cct` has it now, the pane shows **Reattach here**, blank until clicked when it is a new one. A banner, a link and **Show** take no shell either.
- **Second window:** it shows **Reattach here** for a shell the first one has. A duplicated browser tab is the exception: it takes the shells and the original shows the button. Until you click **Reattach here** for a shell in one of them, a reload or a tab switch in either takes that shell back.

## Shells agents use

cc agents can open shells and work in them with you, and can use your own shells when their access level allows ([agent shells](agent-shells.md)).

### The access switch

- Each pane's header has a button for what agents may do with that shell: **Private**, **Agents can read**, **Agents can type**. Its menu explains each level.
- Your own shells start Private, a shell an agent opened starts at Agents can type. **Restart** gives the pane a shell of your own, so Private.
- **Taking over:** choose Private (or Agents can read) and agents can no longer type, from their next call on; a wait in progress ends at Private.
- The switch shows only levels the backend has confirmed, and takes no second choice while a change is under way. A change that fails keeps the level and shows the reason in an alert; when only the answer was lost and the chosen level is the newest the page has learned since, there is no alert.
- The switch shows the newest level the page knows, from the pane's connection or the shell list, so even when the connection is dead it corrects itself with the next list requested after the last level came over the connection. A detached or reconnecting pane can still change it. An alert says so when a change worked but the page could not learn the new level. A shell that is gone has no switch.
- After a press, focus goes back to the terminal, so typing goes on; after the keyboard, to the switch. An open menu or dialog keeps focus when the shell's connection or state changes.

### Shells agents opened

- **Mark:** a filled violet chip with a robot, in the pane's header, before the name the agent gave the shell. Violet means "an agent opened this" everywhere on the page.
- **Notice:** a row above the panes says when an agent opened a shell that no pane shows, in any checkout, with or without a tab. One shell at a time, oldest first, with the number that waits.
  - It never changes a tab or a layout by itself. **Show** opens the checkout's tab and gives the shell a pane; **×** dismisses it.
  - Dismissals are kept per browser (`localStorage`, key `code-terminal:dismissed-agent-shells`).
- **Count on the tab:** a tab whose checkout has running agent shells no pane shows has their number in its `⋮` button, dismissed or not. The menu's first item shows them, ended ones too.
- **Show** puts the pane beside the focused one, or below it on a page narrower than `SIDE_BY_SIDE_QUERY` (`frontend/src/App.tsx`). It never starts a shell or gives a shell a second pane.
- **Closing asks first:** closing the pane of a running shell an agent opened, and closing a tab, whose dialog names the agents' shells it kills. Your own pane closes at once.
- An agent's shell outlives the agent's session, and closes by itself when its worktree is deleted.

### When your line blocks agents

- Once you press a key at the shell's prompt, agents cannot type until you press Enter or Ctrl+C, also when you erased the line. Inside a program nothing holds them back: choose Agents can read there. At Agents can type, once this has lasted `HELD_HINT_DELAY_MS` (`frontend/src/terminal/useHeldLine.ts`), the header says **Agents can't type yet: press Enter or Ctrl+C**. Ordinary typing does not bring it up.
- In a header too narrow for the text, a pause badge sits on the switch and the text is at the top of its menu.

### Who observes a shell

An agent can ask to be [told what happens in a shell](observing.md).

- While one does, the pane's header has a button with a bell that reads **1 observer** or **N observers** (for example **2 observers**), never a session's name; a narrow header shows the number only. Its menu names the observers, each with **Stop observing**, which ends that agent's observing at once; the agent is told.
- When an agent falls far behind a flood of output, the terminal pauses for it: a pause badge sits on the button, and a banner under the terminal reads **Paused: waiting for … to read the output.** A program that keeps printing stops; Ctrl+C and other keys still reach it, and **Stop observing** resumes it. In a pane too small for the banners, they scroll within it.
- The terminal goes on by itself once the agent has read the output.

### Links to a shell

- A link an agent gives (`…&shell=<id>`) opens the shell's own checkout and shows or focuses the shell, on load and in an open page. An ended shell is shown too.
- A shell that is gone gives an alert; tabs, panes and focus stay as they are.
- On load the page shows "Opening the linked shell…" until the shell is found, and attaches to no other shell before. In an open page the current view stays. Your own tab actions cancel a link still being looked up; the latest link wins.

## From an ordinary terminal

`cct` (`client/cct.py`) shows a shell in the terminal you are in, as `tmux attach` does. It needs Python 3.9 or later on Linux or macOS, and nothing else.

```sh
curl -fsSo cct http://127.0.0.1:8787/plugins/code-terminal/cct.py && chmod +x cct
```

| Command | Does |
|---|---|
| `cct ls` | lists the shells: id, project, worktree (`-`: the main checkout), state, what agents may do, title |
| `cct attach <id>` | shows a shell here, with its screen and scrollback, taking it from the window that has it |
| `cct open <project> [<worktree>]` | opens a shell and attaches to it |
| `cct access <id> <level>` | sets [what agents may do](#the-access-switch): `private`, `read` or `type` |
| `cct close <id>` | ends a shell, also a running one, without asking |

- **Endpoint:** `--endpoint <url>` on any command, else `CCT_ENDPOINT`, else `DEFAULT_ENDPOINT` (`client/cct.py`), which `--help` shows. It is cc's base address, not the page's; `http` only.
- **From another machine**, through a tunnel: `ssh -N -L 8787:127.0.0.1:8787 <host>`. Such a tunnel exposes all of cc, which has no login, to everyone who can reach its local end.
- **Detach key:** `Ctrl+]`, or `--detach-key ctrl-<char>`. The client leaves after `DETACH_WAIT_S`, or at once when another key follows, and the shell goes on. Pressed twice, the key goes to the program once. The client first sends what you typed before it, and waits for the server to confirm that it read everything. When it takes nothing more for `LEAVE_WAIT_S`, or a slow link holds the confirmation back that long, the client leaves without it and adds `input typed last may not have arrived`.
- **Large pastes:** once `OUTBOX_LIMIT_BYTES` of input waits to be sent, further input is dropped, with a bell, so that the detach key is always read.
- **One client per shell:** `cct attach` takes the shell from the page or `cct` that shows it, and the page's **Reattach here** takes it back. `cct open` takes none: if a window already has the new shell, it ends as for a shell that another client took.
- **Your keys** hold agents back exactly as [in the page](#when-your-line-blocks-agents). In a full-screen program without mouse support most terminals turn the wheel into arrow keys, which count as keys: that can stop an agent's running `steps`.
- **The terminal** gets its modes, colours, title and settings back when the client ends by itself or by a signal in `ENDING_SIGNALS` (`client/cct.py`); another signal, such as SIGKILL, leaves it as the program had it, and `reset` helps. Tab stops a program changed stay changed. The text that was on it moves into its scrollback at the start.
- **Not passed on:** anything the page's xterm would not act on, such as clipboard writes, notifications, images and the kitty keyboard protocol, and every query: the backend answers those. Colour queries get the colours the page last reported.
- A shell opened here is one of your own, Private; the page shows it under [shells no pane shows](#tabs).
- Do not attach to a shell from inside itself: it prints its own output until you detach.

| The attach ended because | Exit code | Message |
|---|---|---|
| the shell exited | its code, or 128 + the signal's number | `[shell <id> exited]` |
| you detached | 0 | `[detached from <id>]`, and a warning when the last input is not confirmed |
| another client took the shell, or `open` found it taken | 0 | `[<id> is now open in another window]` |
| the shell was closed, failed or ended; the connection was lost; anything was refused | 255 | `cct: <endpoint>: <reason>` |
| a signal ended the client | 128 + its number | — |

- Wrong usage gives 2, as does `attach` or `open` without a terminal.
- `Host names this backend's own port`: the endpoint's port happens to be the one the plugin backend listens on. Choose another local port for the tunnel.

### The `cct` dialog

The tab bar's terminal icon explains `cct` and offers its download and commands. It works with no tab open.

- **The check:** each opening, and **Check again**, asks whether `cct` can use the address the page was reached at, by sending requests [without the browser's cookies or login](protocol.md#command-line-client). Nothing is asked while the dialog is closed.
- **Commands** are shown only for an address that works, each with a **Copy** button:
  - fetch with `curl`, or **Download cct.py** and make it runnable with `cat`;
  - `./cct ls`, `./cct attach <id>` and `./cct open <project>` with a real running shell (the focused pane's, else one of the active checkout, else any) and a real checkout (the active one, else the first that can open a shell). Without one, a sentence replaces the command;
  - `--endpoint` on every `cct` command unless the address is the served client's `DEFAULT_ENDPOINT`, and `export CCT_ENDPOINT=…`;
  - under **From another machine**, for a loopback address, an `ssh -N -L` command once you have typed what follows `ssh`.
- **Why there may be no commands:**

| The dialog says | Because |
|---|---|
| it works with http addresses only | the page is not on `http:` |
| the address asks for a login | a request without the login was refused or redirected (a share with its login on) |
| it runs inside another one | the address has `/plugins/` in it, which `cct` refuses |
| could not check | any other answer, or none within `CHECK_TIMEOUT_MS` (`frontend/src/cct/check.ts`); **Check again** repeats it |

A plain-http share with its login switched off works, so its commands are shown.

## Links

- URLs in output and OSC 8 hyperlinks follow one policy (`frontend/src/terminal/links.ts`):
  - only an absolute `http:`/`https:` URL opens; anything else (`javascript:`, `data:`, `file:`, relative, protocol-relative) never does;
  - only on **Ctrl+click** (**Cmd+click** on macOS);
  - in a new window with `noopener,noreferrer`;
  - hovering shows the **real** target, so OSC 8 text cannot disguise it; a refused link shows `blocked link: …`.

## Copy and paste

- **Ctrl+Shift+C** copies the selection (on touch too, through the touch input); **Ctrl+Shift+V** pastes (bracketed when the program asked for it). **Ctrl+C** stays `^C`.
- The browser's context menu and **Cmd+C/V** on macOS work too.

## Shell history

- One history file per **project**, shared by all its worktrees and all its shells: a command run in one shell is in a new shell's history at once, and in a running shell's after its next prompt. Another project never sees it.
- The user's own startup files cannot point history elsewhere.
- Where the files live: local projects `$CONDUCTOR_PLUGIN_DATA_DIR/history/<project>`; projects on another System `$HOME/.local/state/code-terminal/history/<project>` on that System.
- **Shell support:**

| Login shell | History guarantee | [Command completion](agent-shells.md#command-completion) for agents | How it starts |
|---|---|---|---|
| bash | yes | from bash 4.4 | interactive, loading `/etc/profile` and the first of `~/.bash_profile`, `~/.bash_login`, `~/.profile` itself, then pinning history |
| zsh | yes | from zsh 4.3.17, with `zsh/zselect` | login shell; a `ZDOTDIR` wrapper sources the user's files, then pins history and gives `ZDOTDIR` back |
| any other | no | no | cc's default login shell with `HISTFILE` set; the shell may ignore it |

## Touch devices

- **Gate:** the bar renders only when `matchMedia('(hover: none)')` matches (`TOUCH_QUERY` in `useTouchDevice.ts`), and follows changes live. Desktop never has it in the DOM.
- **Soft keyboard:** `disableTextAssist` sets `autocapitalize=off`, `autocorrect=off`, `autocomplete=off`, `spellcheck=false` on every terminal's helper textarea and on the touch input below. SwiftKey ignores `autocapitalize` on a textarea, hence the touch input.
- **Autofill opt-out:** the touch input carries `name="terminal-input"`, `aria-autocomplete="none"`, `data-bwignore`, `data-lpignore`, `data-1p-ignore` and `data-form-type="other"` so password managers do not read it as a login. These are hints and are not proven to stop Bitwarden on Android; the capture page's `F`–`I` variants and `fill` answer measure that.
- **Touch input** (touch only, `attachTouchInput` in `touchInput.ts`): typing goes through a hidden `<input>` (`.xterm-touch-input`, accessible name "Terminal input") created as `type=password` and switched to `type=text`, which keeps soft keyboards from showing suggestions, autocorrecting, auto-spacing or capitalizing. xterm's helper textarea is disabled while it is attached; focus and blur are relayed to xterm so the cursor style and DECSET 1004 reports still work.
  - **Bytes:** every `input` event sends `\x7f` per deleted character, then the inserted text, at once. The field only knows what the keyboard typed since it was last emptied: `TouchInput.clear()` empties it whenever bytes reach the shell another way (bar keys, paste, Ctrl+Shift+V, a Ctrl/Alt-modified chunk, arrows, Tab, Escape, Ctrl/Alt+character), and Enter and Ctrl+C (`\x03`) empty it too, so the keyboard's own edits never reach text from before the clear. Backspace on an empty field still sends one `\x7f`, which deletes one character at the shell cursor. A clear that arrives mid-composition is held until the composition ends: `compositionend`, blur, or the first non-composing edit or key (SwiftKey leaves empty compositions unended). Meanwhile only composing updates are held back; at the end only the text beyond what was already sent goes out, before the key's own bytes (Enter flushes, then sends `\r`). A submitted line (`\r`, `\x03`) drops whatever was held.
  - **Keys:** Backspace on an empty field → `\x7f`; arrows (DECCKM aware), Tab, Escape; Ctrl/Alt plus one character. Paste goes through `Terminal.paste` (bracketed when the application asked, newlines kept). Ctrl+Shift+C / V work on the proxy too (`handleClipboardKey` in `keys.ts`, shared with xterm's textarea).
  - **Caret pinned to the end:** the proxy puts the caret back at the end on `selectionchange`, on a 229 `keydown`, on a non-229 `keydown` and on focus, unless a composition is active.
  - **Bare Backspace:** SwiftKey sends most single-tap Backspaces as a keydown 229 and a keyup 229 about 100 ms later, with no `beforeinput`, `input` or composition event between, moves the caret to 0 and deletes nothing. The proxy treats that pair as a Backspace: after a 40 ms guard it sends one `\x7f` and drops the last character from the field and the sent-text record (on an empty field it just sends the DEL). It does nothing while composing. Any edit event (`beforeinput`, `input`, composition) within the guard cancels it, so a deletion is never sent twice; the accepted cost is that a fast Backspace followed at once by a character can drop the Backspace, since firing it would delete the new character instead. The pending DEL is flushed, in order, before any other bytes go out (Enter, other control keys, paste, bar keys, modified chunks: `TouchInput.flush()`, called from `TerminalPane`'s `onData`) and at once on blur, so it never lands after a CR or after the tab is backgrounded; a keydown whose keyup is lost (blur, Enter) cannot pair with a later keyup. The DEL is sent unmodified (`TouchInput.sending`): an armed Alt or Ctrl is not applied to it and stays armed for the next real key. A held Backspace sends real keyCode-8 events and needed no help (S10 passed on the device without this rule). A single real Backspace key (keyCode 8) on a non-empty field is deleted by the browser, and the resulting `input` event is mirrored; on an empty field the proxy sends the DEL itself.
  - **Spacebar swipe:** SwiftKey sends real arrow keys, which the proxy forwards (`\x1b[D` / `\x1b[C`, application-cursor aware), so the swipe moves the shell cursor.
  - **Limits:** any keyboard key that emits a bare 229 pair would delete one character: the globe/IME-switch key, voice-input start, the GIF, clipboard and settings keys, hide-keyboard and other keyboards are unverified; shift, ?123/ABC, the emoji panel and the spacebar swipe are verified clean on SwiftKey; a hardware keyboard on a touch device loses F-keys, Home/End and Page Up/Down; swipe typing and voice input depend on the keyboard's mode for this field type; Bitwarden may still offer a suggestion and a save-password prompt on an empty field despite the opt-out attributes; the bare-Backspace rule is calibrated to SwiftKey on one Android 10 / Chrome device and iOS is untested. Follows the gate live: leaving touch removes the input and re-enables the textarea.
- **Swipe scrolling** (touch only, `attachTouchScroll` in `touchScroll.ts`, attached to the pane body): a one-finger drag scrolls the scrollback and follows the finger (drag down shows older lines); it stops at the top and bottom and the page never reloads. The pane body gets `touch-action: pinch-zoom` (`none` where `pinch-zoom` is unsupported), so the browser starts no pan and nothing chains out of the plugin frame into cc's page, where a downward overscroll is Chrome's pull-to-refresh. Two-finger pinch zooms the page where supported and never scrolls. Taps are unaffected (listeners are passive). Follows the gate live.
  - **Limits:** no fling/momentum; no scrolling on the alternate screen (vim, less), where a swipe does nothing; the pane header, the extra-keys bar and the tab bar are not covered and can still chain a vertical drag into cc.
- **Device test page:** `harness/mobile-input/` is a standalone page with a real xterm using the production touch setup, the bar, a local echo, the exact bytes sent and an event trace of the touch input. Build: `npx vite build --config harness/mobile-input/vite.config.ts` (output `harness/mobile-input/dist/`). Checklist, run on a phone:
  1. Type `ls` straight after tapping the box: it appears in order. No suggestion strip, no capital first letter, also after switching apps and back.
  2. Backspace: `abc` + 4 × Backspace logs 3 × `\x7f` and one more on the empty field; holding never doubles or stops.
  3. `ls -all.` then Enter logs exactly `ls -all.\r`.
  4. Spacebar swipe: SwiftKey sends real arrow keys, which the touch input forwards (`\x1b[D` / `\x1b[C`), so the shell cursor moves; note whether swipe typing and voice input still work.
  5. Bar Ctrl then `c` logs `\x03`; arrows log their sequences; long-press paste logs the pasted text only.
- **Scroll test page:** `scroll.html` in the same build (`harness/mobile-input/dist/scroll.html`): an xterm with 300 numbered lines, the production touch setup, a **Page loads** counter (`sessionStorage`; a pull-to-refresh of cc's page reloads the frame and raises it), a live **Fix ON/OFF** toggle and a PASS/FAIL checklist: S1 control (fix off, swipe down: the page must reload, else the page does not reproduce the bug), S2 swipe down to `line 001` without reload, S3 swipe back up, S4 typing and single Backspace order, S5 swipe with the keyboard open, S6 spacebar swipe arrows, S7 pinch, S8 observation of a swipe on the strip above the terminal. **Send results** reports through `window.ccArtifact.report` (kind `scroll-check`: steps, notes, load count, echo, fix state, user agent).
- **Event-capture page:** `capture.html` in the same build (`harness/mobile-input/dist/capture.html`) records every keyboard and input event on the field, the bytes xterm sends, and the field after each event settles. Pick a variant with the `A`–`I` buttons (`?v=A` in the URL):
  - `A`: the shipped touch input (the logged field is the proxy), runs S1–S11. Also logs `xf=1|0` on each `fo`/`bl` line, whether xterm's element has its `focus` class after the relayed event, and shows the cursor state with a **Blur field** button.
  - `B`: diagnostic, xterm helper textarea with the text-assist attributes only.
  - `C` / `D`: `B` plus `inputmode="email"` / `inputmode="url"`.
  - `E`: a plain `<input>`, created as a password field and switched to text; no xterm and no bytes.
  - `F`–`I` (autofill diagnostics, built like `E`, steps `S1`, `S4`, `S6`): `F` adds the shipped opt-out attributes (`AUTOFILL_OPT_OUT` in `softKeyboard.ts`), `G` sets `autocomplete="nope"`, `H` stays a password field until first focus, `I` is swapped for a clone after the switch (expected to drop the autofill suggestion and bring the strip back, which would show both come from the same flag).
  - Tap the black box to focus, then type the step shown (`ls -all.`, `ls -all x.`, `x.`, `echo hi  there`, `cd ..`, `teh cat`, and for `A` S7: `abc`, 4 × Backspace, `d`; S8: `abc`, about 5 s untouched, 2 × Backspace, Enter, expecting `a`; S9 "no-op keys": `abc`, then without typing: shift once, the ?123 key and back with ABC, the emoji panel opened and closed, Enter, expecting `abc`; S10 "held Backspace": `abcdef`, hold Backspace until empty, Enter, expecting an empty line; S11 "spacebar swipe": `abc`, swipe the spacebar left and right, Enter, expecting `abc` once the arrow sequences the swipe sends are ignored) with keys only, then press Enter. `E` runs steps `S1`, `S4`, `S6` only. Each step logs one `=` result (`PASS`, `TRAIL` for a trailing-space-only difference, `FAIL`).
  - Answer "Suggestion strip shown?", "First letter capitalized?" and "Bitwarden / autofill suggestion shown?" and "Save-password offer shown?" for each variant; the answers are logged as `!<variant> strip=… caps=… fill=… save=…` when **Send results** is pressed.
  - **Send results** needs `A` run through all its steps on this page load, and sends only the lines since the last `#cap` header (this page load). An answer of `fill=yes` also needs the contexts it appeared in (`!<variant> fillwhen=…`: right after tapping, on the empty field after Enter, while typing, after the number layer, after the emoji panel, a save-password offer). The button stays disabled until the four answers (strip, caps, fill, save) are set for `A` and every variant run since the page loaded, and `A` has its own focus and blur logged with `xf=` in this page load, not from an earlier one (focus the box, tap **Blur field**; `xf` is read after a timeout); a line beside the button says what is missing. Sending appends the current `!` answers and a `!<variant> xf focus=… blur=…` summary per touch-input variant, and the report always includes the `fo`/`bl` lines. It reports the log through `window.ccArtifact.report` (kind `swiftkey-capture`, `buildReport` in `captureLog.ts`): all `#`, `@`, `=`, `!` lines plus the events of failed or unfinished steps, trimmed oldest-first to `REPORT_LIMIT_BYTES`. It shows `Sent ✓` or `Not sent: <code>`; `NO_BRIDGE` means the page was not opened from cc's artifact link.
  - **Copy log** copies the whole log (headers first) to the clipboard, or selects the read-only box below it. The log persists in `localStorage` under `capture-log` across reloads; **Clear log** asks first.
- **Bar** (`role="toolbar"`, "Extra keys", under each pane; keys from `EXTRA_KEYS`): Esc, Tab, Ctrl, Alt, `~ | / -`, ← ↑ ↓ →.
- **Focus:** a tap never blurs the terminal (the soft keyboard stays up) and focuses the tapped pane.
- **Ctrl/Alt:** one tap arms the next key (one-shot); a second tap within `DOUBLE_TAP_MS` locks it; tapping a locked or armed-but-slow modifier clears it. Armed state shows as `aria-pressed` and `data-mod-state` (`once`/`locked`). They apply to bar keys and to characters typed on the soft keyboard.
- **Bytes:**
  - Ctrl: `a–z`/`A–Z`/`@[\]^_` → `code & 0x1f`, space → `\x00`, `?` → `\x7f`; other characters unchanged.
  - Alt: prefixes ESC.
  - Arrows: `\x1b[X` normally, `\x1bOX` in application-cursor mode (read at tap time); with Ctrl/Alt `\x1b[1;<m>X`, m = 1 + 2·alt + 4·ctrl, in either mode.
  - Terminal reports (ESC-led, non-arrow) pass through unmodified and do not consume an armed modifier.
- **Keyboard resize:** relies on `interactive-widget=resizes-content` (set by cc's host page and the plugin's `index.html`); the pane refits and resizes the pty.

## Theme

- Background, foreground, cursor and selection follow cc's light/dark tokens live; the 16 ANSI colours are xterm's defaults. 256-colour and truecolor output render.
- Font: the host's Geist Mono.

## Standalone

- Opened without cc behind it (`npm start` alone), the page says to open it through code-conductor; nothing else works.

## Security decisions

- Not loaded: xterm's clipboard addon (OSC 52 cannot write the clipboard), image addon, WebGL addon, ligatures addon; xterm's `windowOptions` stay off.
- Titles, agents' shell names, cc reasons and errors render as text, never markup. Names and titles sit in `<bdi>`; inside a sentence of the page (notice, alert, dialog) they are set apart by weight and background (`frontend/src/GivenName.tsx`), so quotes or separators in them cannot pass for the page's.
- The request guard and CSP: [protocol](protocol.md#request-guard).
