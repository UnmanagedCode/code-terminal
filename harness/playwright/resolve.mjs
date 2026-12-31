import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.env.CC_PROJECTS_ROOT;
if (!root) throw new Error('CC_PROJECTS_ROOT is not set: export the absolute projects root');

// The URL of a file of a sibling plugin, to import it from.
export function pluginFile(plugin, ...file) {
  const found = path.join(root, '.plugins', plugin, ...file);
  if (!existsSync(found)) throw new Error(`${plugin} not found at ${found}`);
  return pathToFileURL(found).href;
}

export const BROWSER = pluginFile('code-playwright', 'browser.mjs');
