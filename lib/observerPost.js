// Sends observers their messages (docs/observing.md → Messages): per cc session
// one send at a time, when the session can take it, tried again when it was not
// confirmed. What a message contains counts only once it was sent.
export const RETRY_MS = 30_000;

// Whether a session on this model takes a message during a turn: cc's own rule
// (`resolveMidTurnSteering`), over `GET /api/settings/models`.
async function takesMidTurn(cc, { backend, model }) {
  if (backend === 'claude') return true;
  const { customModels, ollamaCloudModels } = await cc.modelSettings();
  const custom = customModels.find((m) => m.backend === backend && m.model === model);
  if (custom) return custom.midTurnSteering;
  return ollamaCloudModels.find((m) => m.model === model)?.midTurnSteering !== false;
}

const idle = (row) => row.status === 'idle' && !row.rewriteBlocksPrompts;

// `source` holds what is to be said: `hasNotice(id)`, `hasNews(id)`, `notice(id)` and
// `news(id)` (→ {text, commit} or null) and `ended(id)` for a session that is gone.
// `list()` resolves cc's session rows, fetched after the call; `rowOf` finds a live one.
export function createObserverPost({ cc, source, list, rowOf, clock, log }) {
  // Per cc session with a send under way or waiting to be tried again.
  const running = new Set();
  const retries = new Map();
  let stopped = false;

  async function next(id) {
    const row = rowOf(await list(), id);
    if (stopped) return null;
    if (!row) { source.ended(id); return null; }
    if (row.rewriteBlocksPrompts) return null;
    if (source.hasNotice(id) && (row.status === 'idle' || (row.status === 'turn' && await takesMidTurn(cc, row)))) return source.notice(id);
    return idle(row) ? source.news(id) : null;
  }

  async function run(id) {
    running.add(id);
    try {
      while (!stopped && (source.hasNotice(id) || source.hasNews(id))) {
        const message = await next(id);
        if (!message || stopped) break;
        await cc.sendAsPlugin(id, message.text);
        message.commit();
      }
    } catch (e) {
      if (stopped) return;
      log.warn(`observers: a message to session ${id} was not delivered, trying again: ${e.message}`);
      retries.set(id, clock.setTimeout(() => { retries.delete(id); void poke(id); }, RETRY_MS));
    } finally {
      running.delete(id);
    }
  }

  // Sessions poked while their run was under way.
  const again = new Set();
  async function poke(id) {
    if (stopped || retries.has(id)) return;
    if (running.has(id)) return void again.add(id);
    do {
      again.delete(id);
      await run(id);
    } while (again.has(id) && !retries.has(id) && !stopped);
  }

  function forget(id) {
    clock.clearTimeout(retries.get(id));
    retries.delete(id);
    again.delete(id);
  }

  return {
    poke,
    // cc's session list changed: a failed send is tried again at once.
    changed(id) {
      clock.clearTimeout(retries.get(id));
      retries.delete(id);
      void poke(id);
    },
    forget,
    stop() {
      stopped = true;
      for (const id of [...retries.keys()]) forget(id);
    },
  };
}
