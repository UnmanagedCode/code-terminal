import fs from 'node:fs';
import path from 'node:path';

const UUID_RE = /^([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Shortens every UUID in a pane's `sessionId` to its first 8 characters; returns whether there was one.
function shortenIds(tree) {
  let changed = false;
  const stack = [tree];
  while (stack.length) {
    const n = stack.pop();
    if (typeof n !== 'object' || n === null) continue;
    const uuid = typeof n.sessionId === 'string' ? UUID_RE.exec(n.sessionId) : null;
    if (uuid) {
      n.sessionId = uuid[1];
      changed = true;
    }
    stack.push(n.a, n.b);
  }
  return changed;
}

function entries(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}

function layoutFiles(dir) {
  return entries(dir).filter((e) => e.isDirectory()).flatMap(({ name }) => [
    ...entries(path.join(dir, name)).filter((e) => e.isFile() && e.name === 'main.json').map((e) => path.join(dir, name, e.name)),
    ...entries(path.join(dir, name, 'worktrees')).filter((e) => e.isFile() && e.name.endsWith('.json')).map((e) => path.join(dir, name, 'worktrees', e.name)),
  ]);
}

// Atomic: written to a temp file and renamed over the old one.
function replace(file, body) {
  const tmp = `${file}.migrating.tmp`;
  try {
    fs.writeFileSync(tmp, body, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw new Error(`code-terminal: cannot rewrite the layout ${file}: ${e.message}`, { cause: e });
  }
}

// One-shot boot migration: a stored layout that names shells by UUID names them by
// the first 8 characters of it, which `SHELL_ID_RE` accepts. Idempotent: a file without a UUID is not written.
export function migrateLayoutShellIds({ dataDir, log }) {
  let n = 0;
  for (const file of layoutFiles(path.join(dataDir, 'layouts'))) {
    const text = fs.readFileSync(file, 'utf8');
    let tree;
    try {
      tree = JSON.parse(text);
    } catch {
      log.warn(`code-terminal: the layout ${file} is not JSON; left as it is`);
      continue;
    }
    if (!shortenIds(tree)) continue;
    replace(file, JSON.stringify(tree));
    n++;
  }
  if (n) log.log(`code-terminal: shortened the shell ids in ${n} stored layouts`);
}
