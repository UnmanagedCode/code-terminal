import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { addProviderProject, startScratchCc } from '../../harness/scratch-cc.mjs';
import { CLIENT, DETACH, openCct, runCct, startRelay } from '../cctTerminal.mjs';
import { tmpDir, until } from '../helpers.mjs';
import { which } from '../realShells.mjs';
import { SKIP, pluginApi } from './realCc.mjs';

let scratch;
let remotePath;
const clients = [];

before(async () => {
  if (SKIP) return;
  scratch = await startScratchCc();
  remotePath = await addProviderProject(scratch, { system: 'ref', name: 'remote1' });
}, { timeout: 300_000 });

after(async () => {
  for (const t of clients) t.close();
  if (scratch) await scratch.stop();
});

const opts = { skip: SKIP, timeout: 120_000 };
const cct = (args, { url = scratch.url, ...o } = {}) => {
  const t = openCct([args[0], '--endpoint', url, ...args.slice(1)], o);
  clients.push(t);
  return t;
};
const screenOf = async (t) => {
  await t.drawn();
  const b = t.term.buffer.active;
  return Array.from({ length: t.term.rows }, (_, y) => b.getLine(b.baseY + y).translateToString(true)).join('\n');
};
const screenShows = (t, pattern) => until(async () => pattern.test(await screenOf(t)), 15_000, `${pattern} on the screen`);
const newest = async () => (await pluginApi(scratch, 'GET', 'api/sessions')).json.sessions.at(-1);

test('the client comes from cc as one file that runs', opts, async () => {
  const file = path.join(tmpDir(), 'cct');
  execFileSync('curl', ['-fsSo', file, `${scratch.pluginBase}cct.py`]);
  assert.deepEqual(fs.readFileSync(file), fs.readFileSync(CLIENT));
  const r = await runCct(['ls', '--endpoint', scratch.url], { client: file });
  assert.deepEqual([r.code, r.stderr], [0, '']);
});

test('a shell opened from the terminal runs in the project, and its exit code is the client\'s', opts, async () => {
  const t = cct(['open', 'alpha'], { cols: 100, rows: 30 });
  await screenShows(t, /\$ $/m);
  t.type('pwd; stty size\r');
  await screenShows(t, /\/alpha\n30 100\n/);
  t.type('exit 7\r');
  assert.deepEqual(await t.ended(), { code: 7, sameSettings: true });
});

test('through a relay on another port, a shell is attached to, detached from and closed', opts, async () => {
  const relay = await startRelay(scratch.port);
  try {
    const first = cct(['open', 'alpha']);
    await screenShows(first, /\$ $/m);
    first.type('echo before-$((40 + 2))\r');
    await screenShows(first, /^before-42$/m);
    const { id } = await newest();
    const second = cct(['attach', id], { url: relay.url });
    assert.equal((await first.ended()).code, 0);
    await screenShows(second, /^before-42$/m);
    second.type(DETACH);
    assert.deepEqual(await second.ended(), { code: 0, sameSettings: true });
    assert.equal((await runCct(['close', '--endpoint', relay.url, id])).code, 0);
    assert.doesNotMatch((await runCct(['ls', '--endpoint', relay.url])).stdout, new RegExp(id));
  } finally { await relay.close(); }
});

// The diagnostics hold both screens, to look at.
test('vim and top work, and leave the terminal as it was', { ...opts, skip: SKIP || (which('vim') && which('top') ? false : 'needs vim and top') }, async (ctx) => {
  const t = cct(['open', 'alpha']);
  await screenShows(t, /\$ $/m);
  t.type('seq -f "line %g" 1 100 > notes; vim notes\r');
  await screenShows(t, /^line 20$/m);
  await until(() => t.term.buffer.active.type === 'alternate', 10_000, 'the alternate screen');
  t.type('GoA new line');
  await screenShows(t, /^A new line$/m);
  t.type('\x1b');
  t.type(':set number\r');
  await screenShows(t, /^ *101 A new line$/m);
  const { id } = await newest();
  const vim = await screenOf(t);
  ctx.diagnostic(`vim:\n${vim}`);
  // A second client gets the same screen from the replay.
  const again = cct(['attach', id]);
  await screenShows(again, /^ *101 A new line$/m);
  assert.equal(await screenOf(again), vim);
  again.type(':wq\r');
  await screenShows(again, /\$ $/m);
  assert.equal(again.term.buffer.active.type, 'normal');
  again.type('top\r');
  await screenShows(again, /^top - [^]*PID USER[^\n]*\n *\d+ \S+ /m);
  ctx.diagnostic(`top:\n${await screenOf(again)}`);
  again.type('q');
  await screenShows(again, /\$ $/m);
  again.type('tail -n 1 notes; exit\r');
  assert.deepEqual(await again.ended(), { code: 0, sameSettings: true });
  assert.match(again.text(), /^A new line$/m);
  for (const { term, replies } of [t, again]) {
    assert.deepEqual([term.modes.applicationCursorKeysMode, term.modes.bracketedPasteMode, term.modes.mouseTrackingMode, term._core.coreService.isCursorHidden], [false, false, 'none', false]);
    assert.equal(replies.replace(/\x1b\[[IO]/g, ''), '');
  }
});

test('a project on another System is no different', opts, async () => {
  const t = cct(['open', 'remote1']);
  await screenShows(t, /\$ $/m);
  t.type('pwd\r');
  await until(() => t.raw.includes(`${remotePath}\r\n`), 15_000, 'the path');
  assert.match((await runCct(['ls', '--endpoint', scratch.url])).stdout, /^\w+ +remote1 +- +running/m);
  t.type('exit 5\r');
  assert.equal((await t.ended()).code, 5);
});
