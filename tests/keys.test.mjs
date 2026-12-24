import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keyBytes } from '../lib/keys.js';

test('named keys send what a terminal sends for them', () => {
  for (const [name, bytes] of Object.entries({
    Enter: '\r', Tab: '\t', Escape: '\x1b', Backspace: '\x7f', Delete: '\x1b[3~', Space: ' ', PageUp: '\x1b[5~', PageDown: '\x1b[6~',
    F1: '\x1bOP', F4: '\x1bOS', F5: '\x1b[15~', F12: '\x1b[24~', 'Ctrl+c': '\x03', 'Ctrl+C': '\x03', 'Ctrl+[': '\x1b', 'Ctrl+_': '\x1f', 'Alt+b': '\x1bb', 'Alt+é': '\x1bé',
  })) assert.equal(keyBytes(name, false), bytes, name);
});

test('arrows, Home and End follow the application-cursor mode', () => {
  for (const [name, final] of Object.entries({ Up: 'A', Down: 'B', Right: 'C', Left: 'D', Home: 'H', End: 'F' })) {
    assert.equal(keyBytes(name, false), `\x1b[${final}`);
    assert.equal(keyBytes(name, true), `\x1bO${final}`);
  }
});

test('anything else is no key', () => {
  for (const name of ['', 'enter', 'F13', 'Ctrl+', 'Ctrl+1', 'Ctrl+cc', 'Alt+', 'Alt+ab', 'Alt+\n', 'constructor', 'toString']) assert.equal(keyBytes(name, false), null, name);
});
