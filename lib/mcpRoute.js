// `POST /api/mcp`: the tool-call envelope between cc and the tools
// (docs/protocol.md → Tool calls). A well-formed call is always answered 200;
// a refusal is `{error, code, details?}`.
import express from 'express';
import { Refusal } from './refusal.js';
import { isJsonRequest, toolCallRefusal } from './requestGuard.js';
import { VIEWS, screenCut, shownRanges } from './toolViews.js';

const BODY_LIMIT = '256kb';
// The codes cc accepts from a plugin.
const CODE_RE = /^[A-Z][A-Z0-9_]*$/;

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

// What an answer holds in full of the output `seen` names: the JSON result all of
// it, the text view what it does not cut.
function delivered(observers, tool, format, result, seen, signal) {
  if (!seen) return;
  const commands = seen.commands ?? [];
  if (format === 'json') {
    const whole = seen.view === 'screen' ? [] : [[seen.from, seen.position]];
    return observers.delivered(seen, [...whole, ...commands.map((c) => [c.from, c.to])], signal);
  }
  return observers.delivered({ ...seen, screenCut: seen.view === 'screen' && screenCut(result) }, shownRanges(tool, result, commands), signal);
}

// `tools` and `observers` are null when the backend runs standalone.
export function createMcpRoute({ tools, observers, listenPort, log }) {
  const router = express.Router();
  const fail = (res, status, code, error) => res.status(status).json({ code, error });

  router.use((req, res, next) => {
    if (!tools) return fail(res, 503, 'HOST_UNAVAILABLE', 'Code Terminal works only when opened through code-conductor');
    const why = req.method === 'POST' ? toolCallRefusal(req.headers, listenPort()) : 'the tool endpoint takes only POST';
    if (why) {
      log.warn(`refused ${req.method} ${req.originalUrl}: ${why}`);
      return fail(res, 403, 'REQUEST_REFUSED', `request refused: ${why}`);
    }
    if (!isJsonRequest(req.headers)) return fail(res, 415, 'UNSUPPORTED_MEDIA_TYPE', 'a tool call must be sent as application/json');
    next();
  });
  router.use(express.json({ limit: BODY_LIMIT }));

  router.post('/', async (req, res) => {
    const { tool, arguments: args = {}, caller, format } = isObject(req.body) ? req.body : {};
    if (typeof tool !== 'string' || !isObject(caller) || (format !== 'text' && format !== 'json')) {
      return fail(res, 400, 'INVALID_ARGUMENT', "body must be {tool, arguments, caller, format: 'text' | 'json'}");
    }
    // cc hangs up at its deadline or when the caller goes away.
    const hangup = new AbortController();
    res.on('close', () => { if (!res.writableFinished) hangup.abort(); });
    let body;
    try {
      const { result, seen } = await tools.call(tool, args, caller.sessionId, { signal: hangup.signal });
      // Counted before the answer goes, so that the caller's next call finds it done.
      // cc hung up: the caller did not get it, and can read it again.
      if (!hangup.signal.aborted) await delivered(observers, tool, format, result, seen, hangup.signal);
      // What still holds the terminal for the caller after this read.
      if (tool === 'read_shell' && observers.paused(seen.id, seen.shell)) result.held = observers.held(seen.id, seen.shell);
      body = format === 'json' ? { structured: result } : { text: VIEWS[tool](result) };
    } catch (e) {
      if (hangup.signal.aborted) return;
      if (e instanceof Refusal) {
        body = { error: e.error, code: CODE_RE.test(e.code ?? '') ? e.code : 'HOST_REFUSED', ...(e.details ? { details: e.details } : {}) };
      } else {
        log.error(e);
        body = { error: `${tool} failed inside the plugin backend`, code: 'INTERNAL' };
      }
    }
    res.json(body);
  });

  router.use((err, _req, res, next) => {
    if (err.type === 'entity.too.large') return fail(res, 413, 'INVALID_ARGUMENT', `body over ${BODY_LIMIT}`);
    if (err.type === 'entity.parse.failed') return fail(res, 400, 'INVALID_ARGUMENT', 'body is not JSON');
    next(err);
  });
  return router;
}
