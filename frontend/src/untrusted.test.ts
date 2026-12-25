import { expect, test } from 'vitest';
import { plainText } from './untrusted';

// Invariant: an agent's or program's text cannot reorder or break the attribute text around it, and stays otherwise as it is.
test('direction-changing and control characters are dropped, everything else is kept', () => {
  expect(plainText('dev\u202e revres\u2066\u2069\u200f\n')).toBe('dev revres');
  expect(plainText('<b>שרת</b> 日本 🚀')).toBe('<b>שרת</b> 日本 🚀');
});
