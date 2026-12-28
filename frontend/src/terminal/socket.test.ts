import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { connectSession, type ConnState } from './socket';

class FakeSocket {
  static OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 0;
  binaryType = '';
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  constructor(readonly url: URL) { FakeSocket.all.push(this); }
  sent: unknown[] = [];
  send(data: unknown) { this.sent.push(data); }
  close() {}
  open() { this.readyState = 1; this.onopen?.(); }
  drop(code: number) { this.readyState = 3; this.onclose?.({ code }); }
}

const ID = '0b7c1f5e';
let sessions: { id: string }[];
let colors = { foreground: '#010101', background: '#020202', cursor: '#030303' };
const fetchMock = vi.fn(async () => new Response(JSON.stringify({ sessions }), { status: 200, headers: { 'content-type': 'application/json' } }));

beforeEach(() => {
  FakeSocket.all = [];
  sessions = [{ id: ID }];
  fetchMock.mockClear();
  sessionStorage.clear();
  localStorage.clear();
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function connect(id = ID, attach = connectSession) {
  const states: ConnState['kind'][] = [];
  const shells: unknown[] = [];
  const levels: unknown[] = [];
  const lines: boolean[] = [];
  const observers: unknown[] = [];
  const conn = attach(id, () => ({ cols: 80, rows: 24 }), {
    onHello() {}, onBytes() {}, onState: (s) => states.push(s.kind),
    onShell: (s) => shells.push(s), onAccess: (l) => levels.push(l), onUserLine: (o) => lines.push(o),
    onObservers: (o) => observers.push(o),
  }, () => colors);
  FakeSocket.all.at(-1)!.open();
  const hear = (m: unknown) => FakeSocket.all.at(-1)!.onmessage?.({ data: JSON.stringify(m) });
  return { conn, states, shells, levels, lines, observers, hear };
}

describe('connectSession', () => {
  // Invariant: who observes is heard with every hello and change, and unknown once the socket is gone.
  test('observers: with hello, with each change, null after a close', () => {
    const { observers, hear } = connect();
    const one = [{ id: 'a', label: 'fix login', paused: false }];
    hear({ type: 'hello', state: { kind: 'running' }, connection: 'c1', observers: one });
    hear({ type: 'observers', observers: [] });
    FakeSocket.all[0].drop(4000);
    expect(observers).toEqual([one, [], null]);
  });

  test('attaches to the session io URL relative to the page, with the size', () => {
    connect();
    const u = FakeSocket.all[0].url;
    expect(u.pathname.endsWith(`/api/sessions/${ID}/io`)).toBe(true);
    expect(u.searchParams.get('cols')).toBe('80');
    expect(['ws:', 'wss:']).toContain(u.protocol);
  });

  test.each([false, true])('close 4000 (another connection has the shell) means detached, with no automatic reattach (after hello: %s)', async (heard) => {
    const { states, hear } = connect();
    if (heard) hear({ type: 'hello', state: { kind: 'running' }, connection: 'c1' });
    FakeSocket.all[0].drop(4000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(states.at(-1)).toBe('detached');
    expect(FakeSocket.all).toHaveLength(1);
  });

  test('reattach() after a detach attaches again', async () => {
    const { conn, states } = connect();
    FakeSocket.all[0].drop(4000);
    conn.reattach();
    expect(FakeSocket.all).toHaveLength(2);
    expect(states.at(-1)).toBe('connecting');
  });

  test('close 4001 (session killed) means ended, with no automatic reattach', async () => {
    const { states } = connect();
    FakeSocket.all[0].drop(4001);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(states.at(-1)).toBe('ended');
    expect(FakeSocket.all).toHaveLength(1);
  });

  test('a dropped socket whose session still exists reattaches by itself', async () => {
    const { states } = connect();
    FakeSocket.all[0].drop(1006);
    expect(states.at(-1)).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(FakeSocket.all.length).toBeGreaterThanOrEqual(2);
  });

  test('a dropped or refused socket whose session is gone means ended, with no reattach', async () => {
    const { states } = connect();
    sessions = [];
    FakeSocket.all[0].drop(1006);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(states.at(-1)).toBe('ended');
    expect(FakeSocket.all).toHaveLength(1);
  });

  test('every connect reports the current colours first', async () => {
    connect();
    const first = FakeSocket.all[0];
    expect(first.sent).toEqual([JSON.stringify({ type: 'colors', ...colors })]);
    colors = { foreground: '#111111', background: '#121212', cursor: '#131313' };
    first.drop(1006);
    await vi.advanceTimersByTimeAsync(5_000);
    const again = FakeSocket.all.at(-1)!;
    expect(again).not.toBe(first);
    again.open();
    expect(again.sent).toEqual([JSON.stringify({ type: 'colors', ...colors })]);
  });

  test('sendColors reports the colours again on an open connection', () => {
    const { conn } = connect();
    conn.sendColors();
    expect(FakeSocket.all[0].sent).toHaveLength(2);
  });

  // Invariant: the backend hears of a key before its bytes, and of no key when the user pressed none.
  test('the key message goes before the bytes, and only when a key was pressed', () => {
    const { conn } = connect();
    const { sent } = FakeSocket.all[0];
    sent.length = 0;
    conn.sendInput('a', true);
    conn.sendInput('b', false);
    const bytes = (text: string) => new TextEncoder().encode(text);
    expect(sent).toEqual([JSON.stringify({ type: 'key' }), bytes('a'), bytes('b')]);
  });

  const hello = { type: 'hello', state: { kind: 'running' }, title: '', access: 'type', openedBy: 'agent', name: 'dev', userLine: true };

  // Invariant: what the switch, the mark and the hint show comes from hello and then from each message.
  test('the origin, the access level and whether agents are held back come from hello, later changes from their messages', () => {
    const { shells, levels, lines, hear } = connect();
    hear(hello);
    expect(shells).toEqual([{ openedBy: 'agent', name: 'dev' }]);
    hear({ type: 'access', access: 'read' });
    hear({ type: 'userLine', open: false });
    expect(levels).toEqual(['type', 'read']);
    expect(lines).toEqual([true, false]);
  });

  // Invariant: the page never shows a level it does not know.
  test('a level outside ACCESS_LEVELS is ignored', () => {
    const { levels, hear } = connect();
    hear({ ...hello, access: 'root' });
    hear({ type: 'access', access: 'root' });
    hear({ type: 'access' });
    expect(levels).toEqual([]);
  });

  // Invariant: a page that no longer hears changes does not claim that agents are held back.
  test.each([4000, 4001, 1006])('a socket closed with %i keeps the level and no longer says that agents are held back', (code) => {
    const { levels, lines, hear } = connect();
    hear(hello);
    FakeSocket.all[0].drop(code);
    expect(levels).toEqual(['type']);
    expect(lines).toEqual([true, false]);
  });

  const named = (socket = FakeSocket.all.at(-1)!) => [socket.url.searchParams.get('connection'), socket.url.searchParams.get('takeover')];
  const welcome = (connection: string) => ({ type: 'hello', state: { kind: 'running' }, connection });

  // Invariant: a page that never had the shell claims no connection and takes nothing over.
  test('a first connect sends no connection ID and no takeover', () => {
    connect();
    expect(named()).toEqual([null, null]);
  });

  // Invariant: a reconnect, a remount and a reload name the last connection, and none takes over.
  test('the ID from hello goes with a reconnect after a drop and with a second connect for the shell', async () => {
    const { hear, conn } = connect();
    hear(welcome('c1'));
    FakeSocket.all[0].drop(1006);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(FakeSocket.all).toHaveLength(2);
    expect(named()).toEqual(['c1', null]);
    conn.close();
    connect();
    expect(named()).toEqual(['c1', null]);
  });

  // Invariant: an ID belongs to one shell.
  test('the ID of one shell is not sent for another', () => {
    connect().hear(welcome('c1'));
    connect('other');
    expect(named()).toEqual([null, null]);
  });

  // Invariant: the ID belongs to one browser tab.
  test('a page in a new tab sends no connection ID', () => {
    connect().hear(welcome('c1'));
    sessionStorage.clear(); // A new tab starts empty; localStorage is the same.
    connect();
    expect(named()).toEqual([null, null]);
  });

  // Invariant: the ID outlives the page's modules, as a reload discards them.
  test('the ID from hello is sent after a reload of the page', async () => {
    connect().hear(welcome('c1'));
    vi.resetModules();
    const reloaded = await import('./socket');
    expect(reloaded.connectSession).not.toBe(connectSession);
    connect(ID, reloaded.connectSession);
    expect(named()).toEqual(['c1', null]);
  });

  // Invariant: only the user's click takes over; no retry repeats it.
  test('reattach() takes over, and a retry after it drops does not', async () => {
    const { conn, hear } = connect();
    hear(welcome('c1'));
    FakeSocket.all[0].drop(4000);
    conn.reattach();
    expect(named()).toEqual(['c1', '1']);
    FakeSocket.all[1].drop(1006);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(FakeSocket.all).toHaveLength(3);
    expect(named()).toEqual(['c1', null]);
  });
});
