// One terminal: the upstream socket to cc, a headless xterm mirror that holds
// its screen and bounded scrollback, the output log agents read, what agents may
// do with it, and at most one attached browser client
// (docs/protocol.md → Session I/O; docs/architecture.md → Session lifecycle).
import { randomUUID } from 'node:crypto';
import xtermHeadless from '@xterm/headless';
import serializeAddon from '@xterm/addon-serialize';
import { ACCESS_LEVELS, SCROLLBACK_LINES, clampTitle } from '../shared/terminal.js';
import { CommandTracker } from './commandTracker.js';
import { OutputLog } from './outputLog.js';
import { TerminalColors, parseColors } from './terminalColors.js';
import { WholeOutput, wholeCharacters } from './wholeOutput.js';

export { SCROLLBACK_LINES };
// Output handed to the browser socket and not yet written; past it the upstream is paused.
export const CLIENT_HIGH_WATER_BYTES = 256 * 1024;
// Output written to the mirror and not yet parsed; past it the upstream is paused.
export const MIRROR_HIGH_WATER_BYTES = 1024 * 1024;
// cc's TERMINAL_WS_MAX_MESSAGE_BYTES (src/hostTerminal.ts): cc closes 1009 past it.
export const UPSTREAM_MAX_MESSAGE_BYTES = 64 * 1024;
// Input handed to the upstream and not yet written; past it browser input is paused.
const UPSTREAM_HIGH_WATER_BYTES = 256 * 1024;
// cc's PTY_DIM_MAX (src/systems/protocol.ts): a resize outside 1..PTY_DIM_MAX makes cc kill the program.
export const PTY_DIM_MAX = 4096;
// The most output one write hands to a terminal. xterm can lose a character
// split between two writes, and splits larger ones itself.
const TERMINAL_WRITE_MAX_BYTES = 64 * 1024;

// Browser socket close codes (docs/protocol.md → Session I/O).
export const CLOSE_DETACHED = 4000;
export const CLOSE_KILLED = 4001;

export const isDim = (v) => Number.isInteger(v) && v >= 1 && v <= PTY_DIM_MAX;

function parseMessage(buf) {
  let m;
  try { m = JSON.parse(buf.toString('utf8')); } catch { return null; }
  return typeof m === 'object' && m !== null && !Array.isArray(m) ? m : null;
}

function parseResize(m) {
  if (Object.keys(m).some((k) => k !== 'type' && k !== 'cols' && k !== 'rows')) return null;
  return isDim(m.cols) && isDim(m.rows) ? { cols: m.cols, rows: m.rows } : null;
}

// `buf` in pieces a terminal takes without loss.
function* terminalWrites(buf) {
  for (let at = 0; at < buf.length;) {
    const piece = buf.subarray(at, at + TERMINAL_WRITE_MAX_BYTES);
    const size = wholeCharacters(piece) || piece.length;
    yield piece.subarray(0, size);
    at += size;
  }
}

const toBuffer = (data) => (Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data));

// Tells a client that another connection has the shell, and closes it.
function turnAway(client) {
  client.send(JSON.stringify({ type: 'detached' }));
  client.close(CLOSE_DETACHED, 'attached elsewhere');
}

export class Session {
  #upstream;
  #mirror;
  #serializer;
  #log;
  #colors;
  // `userTyping` as last told to the attached page; null until its `hello`.
  #toldUserLine = null;
  #client = null;
  // The connection ID of the last client let in; it outlives the client, which may reconnect under it.
  #connectionId = null;
  // Live output held while the attached client waits for its snapshot, as buffers; null when live.
  #held = null;
  // Holds back unfinished characters and sequences, so that a page attaches between whole ones.
  #whole = new WholeOutput();
  #now;
  #listeners = new Set();
  // Commands that finished in the output being taken in.
  #finished = [];
  // Resolvers of `flush` calls the mirror has not reached.
  #flushes = new Set();
  #clientOutstanding = 0;
  #mirrorOutstanding = 0;
  #upstreamOutstanding = 0;
  #upstreamPaused = false;
  // Who observes the shell, as the page shows it: [{id, label, paused}].
  #observers = [];
  #killed = false;

  constructor({ id, ordinal, project, worktree, upstream, cols, rows, log, openedBy = 'user', name = null, worktreeCreatedAt = null, reportsCommands = false, now = () => performance.now() }) {
    this.id = id;
    this.ordinal = ordinal;
    this.project = project;
    this.worktree = worktree;
    this.state = { kind: 'running' };
    this.title = '';
    this.openedBy = openedBy;
    this.name = name;
    // cc's creation time of the worktree the shell was opened in: tells it from a later one of the same name.
    this.worktreeCreatedAt = worktreeCreatedAt;
    this.access = openedBy === 'agent' ? 'type' : 'private';
    // Which finished commands belong to agents' input; `reportsCommands`: the shell runs the integration that marks them.
    this.commands = new CommandTracker({ reportsCommands, now, onFinished: (command) => this.#finished.push(command), onPrompt: () => this.output.promptShown() });
    this.output = new OutputLog({ onOsc: (text, position) => this.commands.osc(text, position) });
    // When the program last printed, on the clock `now`.
    this.lastOutputAt = -Infinity;
    // How many key presses the page reported, and how many inputs agents did.
    this.userKeys = 0;
    this.agentInputs = 0;
    // How often access was lowered, and lowered to private: a call sees one that was taken back.
    this.lowerings = 0;
    this.timesPrivate = 0;
    this.#now = now;
    this.#log = log;
    this.#upstream = upstream;
    this.#mirror = new xtermHeadless.Terminal({ cols, rows, scrollback: SCROLLBACK_LINES, cursorBlink: true, allowProposedApi: true });
    this.#serializer = new serializeAddon.SerializeAddon();
    this.#mirror.loadAddon(this.#serializer);
    // The mirror answers terminal queries. `cursorBlink` matches the page's, as mode reports show it.
    const answer = (data) => {
      if (this.state.kind === 'running') this.#upload(Buffer.from(data, 'utf8'));
    };
    this.#mirror.onData(answer);
    this.#colors = new TerminalColors(this.#mirror.parser, answer);
    this.#mirror.onTitleChange((t) => { this.title = clampTitle(t); });
    upstream.on('message', (data, isBinary) => {
      if (this.#killed) return;
      if (isBinary) this.#output(toBuffer(data));
      else this.#control(toBuffer(data));
    });
    upstream.on('close', () => { if (this.state.kind === 'running') this.#setState({ kind: 'ended' }); });
    upstream.on('error', (e) => this.#log.warn(`session ${id}: upstream error: ${e.message}`));
    upstream.resume();
  }

  get info() {
    return {
      id: this.id, ordinal: this.ordinal, project: this.project, worktree: this.worktree, state: this.state, title: this.title,
      access: this.access, openedBy: this.openedBy, name: this.name, observers: this.#observers,
    };
  }

  // Whether the user has typed at the shell's prompt, which keeps agents from typing.
  get userTyping() { return this.commands.userAtPrompt; }

  // Whether a full-screen program shows; false while the mirror is behind the output log.
  get fullScreen() { return this.#mirrorOutstanding === 0 && this.#programFullScreen(); }

  // The alternate screen alone is not enough: a program that died there leaves it showing.
  #programFullScreen() { return this.#mirror.buffer.active.type === 'alternate' && !this.output.abandonedScreen; }

  get appCursorKeys() { return this.#mirror.modes.applicationCursorKeysMode; }

  // Calls `fn(what, command)` after each change, with `what` one of 'output' | 'screen' | 'command' | 'state' |
  // 'access' | 'observers' | 'finished' (with the command that finished); returns the unsubscribe.
  onChange(fn) {
    this.#listeners.add(fn);
    return () => { this.#listeners.delete(fn); };
  }

  setAccess(access) {
    if (access === this.access) return;
    if (ACCESS_LEVELS.indexOf(access) < ACCESS_LEVELS.indexOf(this.access)) this.lowerings++;
    if (access === 'private') this.timesPrivate++;
    this.access = access;
    this.#client?.send(JSON.stringify({ type: 'access', access }));
    this.#changed('access');
  }

  // Takes the shell's observers: the terminal is held while one of them is `paused`.
  setObservers(observers) {
    if (JSON.stringify(observers) === JSON.stringify(this.#observers)) return;
    this.#observers = observers;
    this.#client?.send(JSON.stringify({ type: 'observers', observers }));
    this.#updateUpstreamPause();
    this.#changed('observers');
  }

  // Resolves once the mirror has parsed all output so far, or the session was
  // killed, with what `look` returns at that very moment: later output may be
  // parsed before the caller continues.
  flush(look = () => {}) {
    if (this.#killed) return Promise.resolve(look());
    return new Promise((resolve) => {
      const done = () => { this.#flushes.delete(done); resolve(look()); };
      this.#flushes.add(done);
      this.#mirror.write('', done);
    });
  }

  // What the mirror shows, with up to `lines` scrollback lines above it: one line of
  // `text` per row, so the cursor's is line `scrollback + cursor.row`.
  screen(lines = 0) {
    const b = this.#mirror.buffer.active;
    const scrollback = Math.min(lines, b.baseY);
    const text = [];
    for (let y = b.baseY - scrollback; y < b.baseY + this.#mirror.rows; y++) text.push((b.getLine(y)?.translateToString(true) ?? '').replace(/ +$/, ''));
    return {
      text: text.join('\n'),
      rows: this.#mirror.rows,
      scrollback,
      cursor: { row: b.cursorY + 1, col: Math.min(b.cursorX + 1, this.#mirror.cols) },
      fullScreen: this.#programFullScreen(),
    };
  }

  // The text on the screen, with soft-wrapped lines joined.
  shownText() {
    const b = this.#mirror.buffer.active;
    let text = '';
    for (let y = b.baseY; y < b.baseY + this.#mirror.rows; y++) {
      const line = b.getLine(y);
      const wrapsOn = b.getLine(y + 1)?.isWrapped ?? false;
      text += `${line?.translateToString(!wrapsOn) ?? ''}${wrapsOn ? '' : '\n'}`;
    }
    return text;
  }

  // Sends an agent's input; returns the output position just before it.
  type(bytes) {
    const position = this.output.end;
    this.agentInputs++;
    this.commands.agentInput(position, bytes.toString('latin1'));
    this.#upload(bytes);
    this.#changed('command');
    return position;
  }

  // Another client keeps the shell unless this one names the current connection ID or takes over.
  attach(client, { cols, rows, connection = null, takeover = false }) {
    // First: an unhandled 'error' of a refused socket would end the process.
    client.on('error', (e) => this.#log.warn(`session ${this.id}: client error: ${e.message}`));
    const own = connection !== null && connection === this.#connectionId;
    if (this.#client && !own && !takeover) return turnAway(client);
    const previous = this.#client;
    if (previous) {
      this.#detach();
      turnAway(previous);
    }
    this.#client = client;
    // A reconnect keeps its ID: the client may never have received a new one.
    if (!own || takeover) this.#connectionId = randomUUID();
    this.#clientOutstanding = 0;
    client.on('message', (data, isBinary) => {
      if (this.#client !== client) return;
      if (isBinary) this.#input(toBuffer(data));
      else this.#browserControl(toBuffer(data));
    });
    client.on('close', () => { if (this.#client === client) this.#detach(); });
    if (isDim(cols) && isDim(rows)) this.#resize(cols, rows);
    // The snapshot is taken once the mirror has parsed everything written before
    // this point; output arriving meanwhile is held and sent after it.
    this.#held = [];
    this.#toldUserLine = null;
    this.#mirror.write('', () => {
      if (this.#client !== client) return;
      this.#toldUserLine = this.userTyping;
      client.send(JSON.stringify({
        type: 'hello', state: this.state, title: this.title, scrollback: SCROLLBACK_LINES,
        access: this.access, openedBy: this.openedBy, name: this.name, userLine: this.#toldUserLine,
        connection: this.#connectionId, observers: this.#observers,
      }));
      for (const piece of terminalWrites(Buffer.from(this.#snapshot(), 'utf8'))) this.#toClient(piece);
      const held = this.#held;
      this.#held = null;
      for (const buf of held) this.#toClient(buf);
    });
  }

  // What brings an empty terminal to the mirror's screen, cursor, attributes and modes.
  #snapshot() {
    const { cursorX, cursorY } = this.#mirror.buffer.active;
    // The addon moves the cursor from where the text ends, and is off by one when that is the right edge.
    // A cursor past that edge, about to wrap, has no position of its own to set.
    const cursor = cursorX < this.#mirror.cols ? `\x1b[${cursorY + 1};${cursorX + 1}H` : '';
    return this.#serializer.serialize() + cursor;
  }

  kill() {
    if (this.#killed) return;
    this.#killed = true;
    if (this.state.kind === 'running') this.state = { kind: 'ended' };
    const client = this.#client;
    this.#detach();
    client?.close(CLOSE_KILLED, 'session closed');
    this.#upstream.close();
    this.#mirror.dispose();
    for (const done of [...this.#flushes]) done();
    this.#changed('state');
  }

  #changed(what, detail) {
    // One removed during the round, by a change nested in it, must not run.
    for (const fn of [...this.#listeners]) if (this.#listeners.has(fn)) fn(what, detail);
  }

  #detach() {
    this.#client = null;
    this.#held = null;
    this.#clientOutstanding = 0;
    this.#upstreamOutstanding = 0;
    this.#updateUpstreamPause();
  }

  #output(buf) {
    this.lastOutputAt = this.#now();
    this.output.append(buf);
    this.commands.printed(this.output.end);
    this.#reportUserLine();
    const whole = this.#whole.push(buf);
    for (const piece of terminalWrites(whole)) this.#deliver(piece);
    // After the mirror has the output: a wait that looks again here flushes it.
    for (const command of this.#finished.splice(0)) this.#changed('finished', command);
    this.#changed('output');
  }

  // Hands one output chunk to the mirror and the client.
  #deliver(buf) {
    this.#mirrorOutstanding += buf.length;
    this.#mirror.write(buf, () => {
      this.#mirrorOutstanding -= buf.length;
      this.#updateUpstreamPause();
      if (this.fullScreen) this.#changed('screen');
    });
    if (this.#held) this.#held.push(buf);
    else if (this.#client) this.#toClient(buf);
    this.#updateUpstreamPause();
  }

  #toClient(buf) {
    const client = this.#client;
    this.#clientOutstanding += buf.length;
    client.send(buf, { binary: true }, () => {
      if (this.#client !== client) return;
      this.#clientOutstanding -= buf.length;
      this.#updateUpstreamPause();
    });
  }

  // Paused while the client or the mirror is behind, or an observer's buffer is full; resumed only once all have caught up.
  #updateUpstreamPause() {
    const held = this.#observers.some((o) => o.paused);
    const behind = held || this.#clientOutstanding >= CLIENT_HIGH_WATER_BYTES || this.#mirrorOutstanding >= MIRROR_HIGH_WATER_BYTES;
    const caughtUp = !held && this.#clientOutstanding === 0 && this.#mirrorOutstanding < MIRROR_HIGH_WATER_BYTES;
    if (!this.#upstreamPaused && behind) {
      this.#upstreamPaused = true;
      this.#upstream.pause();
    } else if (this.#upstreamPaused && caughtUp) {
      this.#upstreamPaused = false;
      this.#upstream.resume();
    }
  }

  #control(buf) {
    let m;
    try { m = JSON.parse(buf.toString('utf8')); } catch { m = null; }
    if (m?.type === 'exit') this.#setState({ kind: 'exited', code: m.code ?? null, signal: m.signal ?? null });
    else if (m?.type === 'failed') this.#setState({ kind: 'failed', code: m.code ?? null, error: String(m.error ?? '') });
    else this.#log.warn(`session ${this.id}: unexpected text from cc: ${buf.toString('utf8').slice(0, 200)}`);
  }

  #setState(state) {
    this.state = state;
    this.#client?.send(JSON.stringify({ type: 'state', state }));
    this.#client?.resume();
    this.#changed('state');
  }

  #input(buf) {
    if (this.state.kind !== 'running') return;
    const client = this.#client;
    this.#upstreamOutstanding += buf.length;
    this.#upload(buf, (n) => {
      if (this.#client !== client) return;
      this.#upstreamOutstanding -= n;
      if (this.#upstreamOutstanding === 0) client.resume();
    });
    if (this.#upstreamOutstanding >= UPSTREAM_HIGH_WATER_BYTES) client.pause();
  }

  // The page says that the user pressed a key; the bytes follow in a message of their own.
  #keyPressed() {
    if (this.state.kind !== 'running') return;
    this.userKeys++;
    this.commands.userInput();
    this.#reportUserLine();
    this.#changed('command');
  }

  // Tells the attached page when the user's typing starts or stops keeping agents out: the yes/no only.
  #reportUserLine() {
    const open = this.userTyping;
    if (this.#toldUserLine === null || open === this.#toldUserLine) return;
    this.#toldUserLine = open;
    this.#client?.send(JSON.stringify({ type: 'userLine', open }));
  }

  // Sends input to cc in messages it accepts; `written(n)` runs as each is written.
  #upload(buf, written = () => {}) {
    for (let at = 0; at < buf.length; at += UPSTREAM_MAX_MESSAGE_BYTES) {
      const chunk = buf.subarray(at, at + UPSTREAM_MAX_MESSAGE_BYTES);
      this.#upstream.send(chunk, { binary: true }, () => written(chunk.length));
    }
  }

  #browserControl(buf) {
    const m = parseMessage(buf);
    const resize = m?.type === 'resize' ? parseResize(m) : null;
    const colors = m?.type === 'colors' ? parseColors(m) : null;
    if (resize) this.#resize(resize.cols, resize.rows);
    else if (colors) this.#colors.setPageColors(colors);
    else if (m?.type === 'key') this.#keyPressed();
    else this.#log.warn(`session ${this.id}: dropped a browser text message that is not a valid resize, valid colors or a key press`);
  }

  #resize(cols, rows) {
    this.#mirror.resize(cols, rows);
    if (this.state.kind === 'running') this.#upstream.send(JSON.stringify({ type: 'resize', cols, rows }));
  }
}
