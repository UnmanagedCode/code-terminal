// The attach socket of one pane (docs/protocol.md → Session I/O). A dropped
// socket reattaches with backoff while the backend still has the session; a
// refused or dropped one whose session is gone means the session ended. Each
// connect names the shell's last connection ID, so the backend lets this tab back
// in; only `reattach` takes a shell that another connection has.
import { ACCESS_LEVELS, type AccessLevel, type TerminalColors } from '../../../shared/terminal.js';
import { listSessions, type Observer, type SessionState, type ShellOrigin } from '../api';
import { getTabItem, setTabItem } from '../storage';

export type ConnState = SessionState | { kind: 'connecting' } | { kind: 'reconnecting' } | { kind: 'detached' };

export interface ConnHandlers {
  // Sent before the replay: the terminal is reset, then the snapshot arrives as bytes.
  onHello(state: SessionState, title: string): void;
  // Who opened the shell; with every hello.
  onShell(shell: ShellOrigin): void;
  // What agents may do with the shell; with every hello and change.
  onAccess(level: AccessLevel): void;
  // Whether the user has typed at the shell's prompt, which keeps agents from typing; false while the page hears no changes.
  onUserLine(open: boolean): void;
  // Who observes the shell; with every hello and change, and null while the page hears no changes.
  onObservers(observers: Observer[] | null): void;
  onBytes(data: Uint8Array): void;
  onState(state: ConnState): void;
}

export interface Connection {
  // `pressed`: the user entered it, so it is no report the terminal sends by itself.
  sendInput(data: string | Uint8Array<ArrayBuffer>, pressed: boolean): void;
  resize(cols: number, rows: number): void;
  // Reports the colours the backend answers colour queries with; also sent on every connect.
  sendColors(): void;
  reattach(): void;
  close(): void;
}

// The backend's browser-socket close codes (lib/session.js).
// Another connection has the shell: taken from this one, or never given to it.
const CLOSE_DETACHED = 4000;
const CLOSE_KILLED = 4001;
const RETRY_MIN_MS = 250;
const RETRY_MAX_MS = 5000;

export function connectSession(id: string, size: () => { cols: number; rows: number }, h: ConnHandlers, colors: () => TerminalColors): Connection {
  let ws: WebSocket | null = null;
  let closed = false;
  let delay = RETRY_MIN_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const encoder = new TextEncoder();
  const connectionKey = `connection:${id}`;

  const stillExists = () => listSessions().then((list) => list.some((s) => s.id === id), () => true);

  function sendColors() {
    if (ws?.readyState !== WebSocket.OPEN) return;
    const { foreground, background, cursor } = colors();
    ws.send(JSON.stringify({ type: 'colors', foreground, background, cursor }));
  }

  function hearAccess(level: unknown) {
    if (ACCESS_LEVELS.includes(level as AccessLevel)) h.onAccess(level as AccessLevel);
  }

  function open(takeover = false) {
    const { cols, rows } = size();
    const url = new URL(`api/sessions/${encodeURIComponent(id)}/io?cols=${cols}&rows=${rows}`, location.href);
    const connection = getTabItem(connectionKey);
    if (connection !== null) url.searchParams.set('connection', connection);
    if (takeover) url.searchParams.set('takeover', '1');
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const s = new WebSocket(url);
    s.binaryType = 'arraybuffer';
    ws = s;
    s.onopen = () => {
      delay = RETRY_MIN_MS;
      sendColors();
    };
    s.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return h.onBytes(new Uint8Array(ev.data as ArrayBuffer));
      let m: { type?: string; state?: SessionState; title?: string; access?: unknown; openedBy?: unknown; name?: unknown; userLine?: unknown; open?: unknown; connection?: unknown; observers?: Observer[] };
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.type === 'hello' && m.state) {
        if (typeof m.connection === 'string') setTabItem(connectionKey, m.connection);
        h.onHello(m.state, typeof m.title === 'string' ? m.title : '');
        h.onShell({ openedBy: m.openedBy === 'agent' ? 'agent' : 'user', name: typeof m.name === 'string' ? m.name : null });
        hearAccess(m.access);
        h.onUserLine(m.userLine === true);
        h.onObservers(m.observers ?? []);
        h.onState(m.state);
      } else if (m.type === 'state' && m.state) {
        h.onState(m.state);
      } else if (m.type === 'access') {
        hearAccess(m.access);
      } else if (m.type === 'observers') {
        h.onObservers(m.observers ?? []);
      } else if (m.type === 'userLine') {
        h.onUserLine(m.open === true);
      }
    };
    s.onclose = (ev) => {
      if (ws !== s || closed) return;
      ws = null;
      h.onUserLine(false);
      h.onObservers(null);
      if (ev.code === CLOSE_DETACHED) return h.onState({ kind: 'detached' });
      if (ev.code === CLOSE_KILLED) return h.onState({ kind: 'ended' });
      h.onState({ kind: 'reconnecting' });
      void stillExists().then((exists) => {
        if (closed) return;
        if (!exists) return h.onState({ kind: 'ended' });
        timer = setTimeout(open, delay);
        delay = Math.min(delay * 2, RETRY_MAX_MS);
      });
    };
  }

  h.onState({ kind: 'connecting' });
  open();
  return {
    sendInput(data, pressed) {
      if (ws?.readyState !== WebSocket.OPEN) return;
      if (pressed) ws.send(JSON.stringify({ type: 'key' }));
      ws.send(typeof data === 'string' ? encoder.encode(data) : data);
    },
    resize(cols, rows) {
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'resize', cols, rows }));
    },
    sendColors,
    reattach() {
      if (closed || ws) return;
      h.onState({ kind: 'connecting' });
      open(true);
    },
    close() {
      closed = true;
      clearTimeout(timer);
      ws?.close();
    },
  };
}
