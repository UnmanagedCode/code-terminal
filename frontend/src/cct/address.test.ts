import { describe, expect, test } from 'vitest';
import cct from '../../../client/cct.py?raw';
import { addressOf, defaultEndpoint, isLoopback, refusedAddress, shellWord } from './address';

// Invariant: cct is given cc's base address as the page was reached: its base path, never its query.
test('the endpoint and the file keep the base path of the page and drop its query', () => {
  expect(addressOf('http://box:8787/plugins/code-terminal/?project=alpha#x')).toEqual({
    endpoint: 'http://box:8787', file: 'http://box:8787/plugins/code-terminal/cct.py',
  });
  expect(addressOf('http://box/cc/base/plugins/code-terminal/?worktree=w')).toEqual({
    endpoint: 'http://box/cc/base', file: 'http://box/cc/base/plugins/code-terminal/cct.py',
  });
});

// Invariant: what cct would refuse is refused: another scheme than http, a path with /plugins/.
test.each([
  ['http://127.0.0.1:8787', null],
  ['http://box/base', null],
  ['http://box/plugins', null],
  ['https://box', 'https'],
  ['http://box/plugins/code-conductor', 'nested'],
])('%s is refused as %s', (endpoint, why) => {
  expect(refusedAddress(endpoint)).toBe(why);
});

// Invariant: a word of a command reaches the program as it is, and ordinary ones are not quoted.
test.each([
  ['http://127.0.0.1:8787', 'http://127.0.0.1:8787'],
  ['http://me@box/a_b%20+c=d,e-f', 'http://me@box/a_b%20+c=d,e-f'],
  ['http://[::1]:8787', "'http://[::1]:8787'"],
  ['my project', "'my project'"],
  ["it's", "'it'\\''s'"],
  ['a$b', "'a$b'"],
])('%s is written as %s', (text, word) => {
  expect(shellWord(text)).toBe(word);
});

test.each([
  ['localhost', true], ['127.0.0.1', true], ['127.1.2.3', true], ['[::1]', true],
  ['192.168.1.5', false], ['box', false], ['127.example.com', false], ['[fe80::1]', false],
])('%s is loopback: %s', (host, loopback) => {
  expect(isLoopback(host)).toBe(loopback);
});

// Invariant: the default is read from the served client itself; unknown when its line is not there.
test('the default endpoint is read from client/cct.py, and is null without its line', () => {
  expect(defaultEndpoint(cct)).toBe('http://127.0.0.1:8787');
  expect(defaultEndpoint(cct.replace(/^DEFAULT_ENDPOINT = .*$/m, ''))).toBeNull();
});
