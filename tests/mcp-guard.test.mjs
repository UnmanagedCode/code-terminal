import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toolCallRefusal } from '../lib/requestGuard.js';
import { CC_HOST, CC_ORIGIN, request, startPlugin, toolHarness } from './helpers.mjs';

const call = { tool: 'list_shells', arguments: {}, caller: { sessionId: 'main', project: 'alpha' }, format: 'json' };
const post = (port, headers, body = call) => request(port, { method: 'POST', path: '/api/mcp', headers, body });
const ccHeaders = (port) => ({ host: `127.0.0.1:${port}`, 'content-type': 'application/json' });

test("cc's exact request passes", async () => {
  const h = await toolHarness();
  try {
    const r = await post(h.plugin.port, ccHeaders(h.plugin.port));
    assert.deepEqual([r.status, r.json], [200, { structured: { shells: [] } }]);
  } finally { await h.close(); }
});

test('an Origin, another Host, another content type or another method is refused', async () => {
  const h = await toolHarness();
  const { port } = h.plugin;
  try {
    const ok = ccHeaders(port);
    for (const [why, headers, status] of [
      ["the backend's own Origin", { ...ok, origin: `http://127.0.0.1:${port}` }, 403],
      ['a null Origin', { ...ok, origin: 'null' }, 403],
      ['a cross-site Origin', { ...ok, origin: 'http://evil.test' }, 403],
      ["cc's Host", { ...ok, host: CC_HOST }, 403],
      ['the page through cc', { ...ok, host: CC_HOST, origin: CC_ORIGIN }, 403],
      ['localhost', { ...ok, host: `localhost:${port}` }, 403],
      ['a rebound name', { ...ok, host: `evil.test:${port}` }, 403],
      ['no port', { ...ok, host: '127.0.0.1' }, 403],
      ['text/plain', { ...ok, 'content-type': 'text/plain' }, 415],
      ['no content type', { host: ok.host }, 415],
    ]) assert.equal((await post(port, headers)).status, status, why);
    for (const method of ['GET', 'PUT', 'DELETE']) assert.equal((await request(port, { method, path: '/api/mcp', headers: ok })).status, 403, method);
    assert.equal(h.fake.requests.length, 0, 'cc was asked about a refused call');
  } finally { await h.close(); }
});

test('toolCallRefusal refuses even an empty Origin', () => {
  assert.equal(toolCallRefusal({ host: '127.0.0.1:4000' }, 4000), null);
  assert.notEqual(toolCallRefusal({ host: '127.0.0.1:4000', origin: '' }, 4000), null);
});

test("every other route still refuses the backend's own port", async () => {
  const h = await toolHarness();
  const { port } = h.plugin;
  try {
    for (const [method, path] of [['GET', '/api/sessions'], ['POST', '/api/sessions'], ['PUT', '/api/sessions/x/access'], ['POST', '/api/mcp/x']]) {
      const r = await request(port, { method, path, headers: ccHeaders(port), body: method === 'GET' ? undefined : {} });
      assert.equal(r.status, 403, `${method} ${path}`);
    }
  } finally { await h.close(); }
});

test('a malformed envelope is a transport error; an unknown tool is an answered refusal', async () => {
  const h = await toolHarness();
  const { port } = h.plugin;
  try {
    for (const body of ['{', '[]', {}, { ...call, format: 'xml' }, { ...call, caller: null }, { ...call, tool: 1 }]) {
      assert.equal((await post(port, ccHeaders(port), body)).status, 400, JSON.stringify(body));
    }
    const r = await post(port, ccHeaders(port), { ...call, tool: 'constructor' });
    assert.deepEqual([r.status, r.json.code], [200, 'TOOL_UNKNOWN']);
  } finally { await h.close(); }
});

test('standalone, the tool endpoint answers 503', async () => {
  const plugin = await startPlugin({});
  try {
    assert.equal((await post(plugin.port, ccHeaders(plugin.port))).status, 503);
  } finally { await plugin.close(); }
});
