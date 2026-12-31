import { afterEach, describe, expect, test, vi } from 'vitest';
import { checkAddress, CHECK_TIMEOUT_MS } from './check';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const address = { endpoint: 'http://box:8787', file: 'http://box:8787/plugins/code-terminal/cct.py' };
const source = "x = 1\nDEFAULT_ENDPOINT = 'http://127.0.0.1:8787'\n";
const rows = [{ id: '0b7c1f5e' }];
const list = () => new Response(JSON.stringify({ sessions: rows }));
const file = (text = source) => new Response(text);
const redirect = () => ({ type: 'opaqueredirect', status: 0, ok: false }) as unknown as Response;

type Answer = () => Response | Promise<Response>;
function answers(sessions: Answer = list, client: Answer = () => file()) {
  const fetch = vi.fn(async (url: string, _init: RequestInit) => (url === 'api/sessions' ? sessions() : client()));
  vi.stubGlobal('fetch', fetch);
  return fetch;
}
const check = (a = address) => checkAddress(a, new AbortController().signal);

// Invariant: both requests are what cct would send: no credentials, no redirect followed, nothing from the cache.
test('both requests omit credentials, follow no redirect and bypass the cache', async () => {
  const fetch = answers();
  await check();
  expect(fetch.mock.calls.map(([url]) => url).sort()).toEqual(['api/sessions', 'cct.py']);
  for (const [, init] of fetch.mock.calls) expect(init).toMatchObject({ credentials: 'omit', redirect: 'manual', cache: 'no-store' });
});

test.each([
  ['https://box', 'https'],
  ['http://box/plugins/code-conductor', 'nested'],
])('%s is %s, and nothing is requested', async (endpoint, kind) => {
  const fetch = answers();
  expect(await check({ ...address, endpoint })).toEqual({ kind });
  expect(fetch).not.toHaveBeenCalled();
});

test('a list of shells and a served client are usable, with the shells', async () => {
  answers();
  expect(await check()).toEqual({ kind: 'usable', sessions: rows, explicit: true });
});

// Invariant: a refusal of either request means a login stands in the way, whatever the other one says.
describe.each([
  ['401', () => new Response('', { status: 401 })],
  ['403', () => new Response('', { status: 403 })],
  ['a redirect', redirect],
])('%s', (_name, answer) => {
  test('for the list of shells is a login', async () => {
    answers(answer);
    expect(await check()).toEqual({ kind: 'login' });
  });
  test('for the client is a login', async () => {
    answers(list, answer);
    expect(await check()).toEqual({ kind: 'login' });
  });
  test('beside a request that failed is a login', async () => {
    answers(() => Promise.reject(new TypeError('Failed to fetch')), answer);
    expect(await check()).toEqual({ kind: 'login' });
  });
});

// Invariant: whatever is not known to work is unsure, with a reason.
test.each<[string, Answer, Answer?]>([
  ['another status for the list', () => new Response('', { status: 500 })],
  ['a list that is not JSON', () => new Response('<html>')],
  ['JSON without sessions', () => new Response('{"ok":true}')],
  ['JSON null', () => new Response('null')],
  ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
  ['another status for the client', list, () => new Response('', { status: 404 })],
  ['a network error for the client', list, () => Promise.reject(new TypeError('Failed to fetch'))],
])('%s is unsure', async (_name, sessions, client) => {
  answers(sessions, client);
  const verdict = await check();
  expect(verdict).toEqual({ kind: 'unsure', reason: expect.stringMatching(/\S/) });
});

test('no answer within CHECK_TIMEOUT_MS is unsure', async () => {
  const clock = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(clock.signal);
  vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => new Promise((_r, reject) => {
    init.signal!.addEventListener('abort', () => reject(init.signal!.reason));
  })));
  const verdict = check();
  expect(timeout).toHaveBeenCalledWith(CHECK_TIMEOUT_MS);
  clock.abort(new DOMException('timed out', 'TimeoutError'));
  expect(await verdict).toEqual({ kind: 'unsure', reason: expect.stringMatching(/no answer/i) });
});

test('aborting the signal given aborts both requests', async () => {
  const fetch = vi.fn((_url: string, init: RequestInit) => new Promise((_r, reject) => {
    init.signal!.addEventListener('abort', () => reject(init.signal!.reason));
  }));
  vi.stubGlobal('fetch', fetch);
  const closed = new AbortController();
  const verdict = checkAddress(address, closed.signal);
  closed.abort();
  await verdict;
  expect(fetch.mock.calls.map(([, init]) => init.signal!.aborted)).toEqual([true, true]);
});

// Invariant: --endpoint is left out only when the served client's default is the address itself.
test.each([
  ['the address', "DEFAULT_ENDPOINT = 'http://box:8787'\n", false],
  ['another address', source, true],
  ['the address with a slash', "DEFAULT_ENDPOINT = 'http://box:8787/'\n", true],
  ['unreadable', 'print()\n', true],
])('with a default that is %s, explicit is right', async (_name, text, explicit) => {
  answers(list, () => file(text));
  expect(await check()).toMatchObject({ explicit });
});
