// The backend's WebSocket to code-conductor, for the hints that its session list
// changed (docs/protocol.md → What the backend sends cc). cc sends them to every
// client, without a subscription. Reconnects with capped backoff.
import WebSocket from 'ws';

const BASE_DELAY_MS = 300;
const MAX_DELAY_MS = 8000;

export function createCcLink({ url, log, clock }) {
  const target = new URL('/ws', url);
  target.protocol = target.protocol === 'https:' ? 'wss:' : 'ws:';
  let onHint = null;
  let socket = null;
  let timer;
  let attempt = 0;

  function connect() {
    // No `origin` option: cc refuses any request that carries one.
    const ws = new WebSocket(target, { perMessageDeflate: false });
    socket = ws;
    // What changed while there was no connection is not sent again.
    ws.on('open', () => { if (socket === ws) { attempt = 0; onHint(); } });
    ws.on('message', (data) => {
      if (socket !== ws) return;
      let frame;
      try { frame = JSON.parse(data.toString('utf8')); } catch (e) { return log.warn(`cc link: a frame that is not JSON: ${e.message}`); }
      if (frame?.t === 'instances') onHint();
    });
    ws.on('error', (e) => { if (socket === ws) log.warn(`cc link: ${e.message}`); });
    ws.on('close', () => {
      if (socket !== ws) return;
      socket = null;
      timer = clock.setTimeout(connect, Math.min(BASE_DELAY_MS * 2 ** attempt++, MAX_DELAY_MS));
    });
  }

  return {
    // Calls `hint` after each connect and each change of the list, until `close`. Once open, does nothing.
    open(hint) {
      if (onHint) return;
      onHint = hint;
      attempt = 0;
      connect();
    },
    close() {
      onHint = null;
      clock.clearTimeout(timer);
      const ws = socket;
      socket = null;
      ws?.terminate();
    },
  };
}
