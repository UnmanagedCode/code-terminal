// The observer registry on real `Session`s with stub sockets, a fake clock and
// an in-memory cc.
import assert from 'node:assert/strict';
import { createObservers } from '../lib/observers.js';
import { Session } from '../lib/session.js';
import { instanceRow } from './fakeCc.mjs';
import { StubSocket, fakeClock, quietLog } from './helpers.mjs';

export const PROMPT = '$ ';
const mark = (body) => `\x1b]7717;42;${body}\x07`;

export function rig({ maxChars = 1000 } = {}) {
  const clock = fakeClock();
  const shells = new Map();
  const r = {
    clock,
    // cc's session rows; `idle(id)` and `turn(id)` set a status and send the hint.
    rows: [instanceRow('obs', 'alpha', null, { status: 'turn' }), instanceRow('two', 'alpha', null, { status: 'turn' })],
    // Every message handed to cc, refused ones included: [session id, text].
    sends: [],
    // (id, text) → nothing when delivered; a test makes it throw.
    send: () => {},
    fetches: 0,
    listing: async () => structuredClone(r.rows),
    models: { customModels: [], ollamaCloudModels: [] },
    log: [],
    link: { opened: false, hint: null, open(fn) { if (!this.opened) { this.opened = true; this.hint = fn; } }, close() { this.opened = false; this.hint = null; } },
    // Lets promises and mirror writes settle; no time passes.
    async settle() {
      for (let i = 0; i < 5; i++) {
        for (const session of shells.values()) await session.flush();
        await new Promise((done) => setImmediate(done));
      }
    },
    async hint() {
      r.link.hint?.();
      await r.settle();
    },
    async status(id, status, more = {}) {
      Object.assign(r.rows.find((row) => row.sessionId === id), { status, ...more });
      await r.hint();
    },
    idle: (id = 'obs') => r.status(id, 'idle'),
    turn: (id = 'obs') => r.status(id, 'turn'),
    async advance(ms) {
      clock.advance(ms);
      await r.settle();
    },
    // A running shell: a plain one, or with `marks` one whose first prompt showed.
    shell(id = 's1', { marks = true, name = null, cols = 80, rows = 24 } = {}) {
      const upstream = new StubSocket();
      const session = new Session({ id, ordinal: 1, project: 'alpha', worktree: null, upstream, cols, rows, log: quietLog, openedBy: 'agent', name, reportsCommands: true, now: clock.now });
      shells.set(id, session);
      const s = {
        session, upstream,
        async print(text) {
          upstream.emit('message', Buffer.from(text), true);
          await r.settle();
        },
        // A command whoever typed it: its output, then the prompt.
        run: (output, status = 0) => s.print(`${mark('C')}${output}${mark('E')}${mark(`P;${status};0`)}${PROMPT}`),
        async exit(code = 0) {
          upstream.emit('message', Buffer.from(JSON.stringify({ type: 'exit', code, signal: null })), false);
          await r.settle();
        },
        kill() {
          shells.delete(id);
          session.kill();
        },
        // What the program printed since the position `from`.
        text: (from) => session.output.read(from).text,
        get end() { return session.output.end; },
      };
      if (marks) upstream.emit('message', Buffer.from(`${mark('P;0;0')}${PROMPT}`), true);
      return s;
    },
    observe(s, { id = 'obs', wake = 'commands', quietMs = null, label = id } = {}) {
      const result = r.observers.observe({ sessionId: id, label }, s.session, { wake, quietMs: wake === 'output' ? quietMs ?? 5000 : null });
      return result;
    },
    // The texts sent to `id` and not yet read by the test.
    taken: 0,
    messages() {
      const fresh = r.sends.slice(r.taken);
      r.taken = r.sends.length;
      return fresh.map(([, text]) => text);
    },
  };
  r.cc = {
    listInstances: () => { r.fetches++; return r.listing(); },
    modelSettings: async () => r.models,
    async sendAsPlugin(id, text) {
      r.sends.push([id, text]);
      await r.send(id, text);
    },
  };
  r.observers = createObservers({ cc: r.cc, link: r.link, manager: { get: (id) => shells.get(id) }, clock, log: { ...quietLog, warn: (m) => r.log.push(m) }, maxChars });
  return r;
}

// The ranges of new output `message` names for the shell `id`, as [from, to] pairs.
export function namedRanges(id, message) {
  const block = message.split('\n\n').find((b) => b.startsWith(`Shell \`${id}\``));
  assert.ok(block, `no block of ${id} in: ${message}`);
  const lists = block.matchAll(/(?:^All new output:|^New output before it:|: new output at|: a full-screen program has new output at) positions ([^.]*)\./gm);
  return [...lists].flatMap(([, list]) => [...list.matchAll(/(\d+) to (\d+)/g)].map(([, from, to]) => [Number(from), Number(to)]));
}

// The text at those ranges, in position order: what the reader of the message gets from `read_shell`.
export const newOutput = (s, message) => namedRanges(s.session.id, message).sort(([a], [b]) => a - b).map(([from, to]) => {
  const { text, missed } = s.session.output.read(from, to);
  assert.equal(missed, false, `${from} to ${to} is gone`);
  return text;
}).join('');

// What the tools hand over after a `read_shell` of output, to override per test.
export const readSeen = (s, { id = 'obs', from, position, ...more }) => ({
  id, shell: s.session.id, kind: 'read', mode: 'consume', view: 'output', from, position, fullScreen: false, ...more,
});
