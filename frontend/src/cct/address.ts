// The address cct is given, worked out from the page's own, and how it is written in a command.

// `endpoint` is cc's base address as this page reached it; `file` is where the client is served.
export type Address = { endpoint: string; file: string };
export type Refusal = 'https' | 'nested';

const bare = (url: URL): string => url.origin + url.pathname.replace(/\/+$/, '');

// The page is served at `<cc's base>/plugins/code-terminal/`.
export function addressOf(href: string): Address {
  const file = new URL('cct.py', href);
  return { endpoint: bare(new URL('../../', href)), file: file.origin + file.pathname };
}

// Why cct would not take `endpoint`, by the rules of `Endpoint` in client/cct.py; null when it would.
export function refusedAddress(endpoint: string): Refusal | null {
  const url = new URL(endpoint);
  if (url.protocol !== 'http:') return 'https';
  return url.pathname.includes('/plugins/') ? 'nested' : null;
}

export const defaultEndpoint = (source: string): string | null => /^DEFAULT_ENDPOINT = '([^']*)'$/m.exec(source)?.[1] ?? null;

// `hostname` as `URL` writes it: IPv4 as a dotted quad, IPv6 in brackets.
export const isLoopback = (hostname: string): boolean =>
  hostname === 'localhost' || hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(hostname);

// One word of a POSIX shell's or zsh's command line.
export const shellWord = (text: string): string =>
  /^[A-Za-z0-9_./:@%+=,-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;
