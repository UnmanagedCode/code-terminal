import { StrictMode } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import cct from '../../../client/cct.py?raw';
import type { ProjectInfo } from '../api';
import { CctDialog } from './CctDialog';

const setURL = (url: string) => (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL(url);
const CC = 'http://127.0.0.1:8787';
beforeEach(() => setURL(`${CC}/plugins/code-terminal/`));
afterEach(() => vi.unstubAllGlobals());

const project = { name: 'alpha', terminal: { state: 'available' }, worktrees: [{ name: 'feat' }] } as unknown as ProjectInfo;
const shell = { id: '0b7c1f5e', project: 'alpha', worktree: null, state: { kind: 'running' } };

type Host = { sessions?: () => Response | Promise<Response>; client?: string };
function host({ sessions = () => new Response(JSON.stringify({ sessions: [shell] })), client = cct }: Host = {}) {
  const fetch = vi.fn(async (url: string) => (url === 'api/sessions' ? sessions() : new Response(client)));
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

const dialog = (o: Partial<Parameters<typeof CctDialog>[0]> = {}) =>
  <CctDialog open onClose={() => {}} active={{ project: 'alpha', worktree: null }} focusedShell={null} projects={[project]} {...o} />;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
async function open(o: Partial<Parameters<typeof CctDialog>[0]> = {}) {
  const view = render(dialog(o));
  await settle();
  return view;
}
const commands = () => Array.from(document.querySelectorAll('code'), (c) => c.textContent!).filter((t) => /[ /]/.test(t));
const cctCommands = () => commands().filter((c) => c.startsWith('./cct '));
const copies = () => screen.queryAllByRole('button', { name: /^Copy / });
const download = () => screen.queryByRole('link', { name: 'Download cct.py' });
const text = () => document.querySelector('dialog')!.textContent!;
const checking = () => screen.queryByText(/^Checking whether cct can use this address/);

// Invariant: nothing is asked before the dialog is opened, and every opening asks again.
test('no request is made while closed, and each opening checks anew', async () => {
  const fetch = host();
  const view = render(dialog({ open: false }));
  await settle();
  expect(fetch).not.toHaveBeenCalled();
  view.rerender(dialog());
  await settle();
  expect(fetch).toHaveBeenCalledTimes(2);
  view.rerender(dialog({ open: false }));
  view.rerender(dialog());
  await settle();
  expect(fetch).toHaveBeenCalledTimes(4);
});

// Invariant: commands and the download are offered only for an address known to work.
test('a usable address gets the commands and the download', async () => {
  host();
  await open();
  expect(download()!.getAttribute('href')).toBe('cct.py');
  expect(download()!.getAttribute('download')).toBe('cct.py');
  expect(commands()).toEqual([
    `curl -fsSo cct ${CC}/plugins/code-terminal/cct.py && chmod +x cct`,
    'cat cct.py > cct && chmod +x cct',
    './cct ls',
    './cct attach 0b7c1f5e',
    './cct open alpha',
    `export CCT_ENDPOINT=${CC}`,
  ]);
});

test.each<[string, string, Host]>([
  ['behind a login', CC, { sessions: () => new Response('', { status: 401 }) }],
  ['of another kind', CC, { sessions: () => new Response('nonsense') }],
  ['over https', 'https://box', {}],
  ['inside another code-conductor', `${CC}/plugins/code-conductor`, {}],
])('an address %s gets no command and no download', async (_why, base, answer) => {
  setURL(`${base}/plugins/code-terminal/`);
  host(answer);
  await open();
  expect(checking()).toBeNull();
  expect(text()).toMatch(/cct can't use this page's address|Could not check/);
  // The message about /plugins/ tells the rule, not the address.
  if (!base.includes('/plugins/')) expect(text()).toContain(base);
  expect(copies()).toEqual([]);
  expect(download()).toBeNull();
  expect(commands()).toEqual([]);
});

// Invariant: every cct command names the address exactly when cct's own default is not it.
test('an address that is not the default is named on every cct command, quoted where needed', async () => {
  setURL('http://[::1]:9000/plugins/code-terminal/');
  host();
  await open();
  const endpoint = "'http://[::1]:9000'";
  expect(cctCommands()).toEqual([
    `./cct ls --endpoint ${endpoint}`,
    `./cct attach --endpoint ${endpoint} 0b7c1f5e`,
    `./cct open --endpoint ${endpoint} alpha`,
  ]);
  expect(commands()).toContain(`export CCT_ENDPOINT=${endpoint}`);
});

test('the default address is named on none', async () => {
  host();
  await open();
  expect(cctCommands()).toHaveLength(3);
  for (const c of cctCommands()) expect(c).not.toContain('--endpoint');
});

// Invariant: the commands carry real values: a `<` would be read by a shell as a redirect.
test('no command holds a placeholder, and without a shell or project there is a sentence instead', async () => {
  host();
  const view = await open();
  for (const c of commands()) expect(c).not.toContain('<');
  view.unmount();
  host({ sessions: () => new Response(JSON.stringify({ sessions: [] })) });
  await open({ projects: [] });
  for (const c of commands()) expect(c).not.toContain('<');
  expect(cctCommands()).toEqual(['./cct ls']);
  expect(text()).toContain('No shell is running now');
  expect(text()).toContain('No project here can open a shell now');
});

// Invariant: the attach command says whether it takes the shell from this page.
test('the focused shell is attached, and said to move to the terminal', async () => {
  host();
  await open({ focusedShell: shell.id });
  expect(cctCommands()).toContain('./cct attach 0b7c1f5e');
  expect(text()).toContain('Reattach here');
});

test('the open command names the active worktree', async () => {
  host();
  await open({ active: { project: 'alpha', worktree: 'feat' } });
  expect(cctCommands()).toContain('./cct open alpha feat');
});

// Invariant: the tunnel command appears only once the user said where to, and only for a loopback address.
test('the tunnel command waits for the field, and "From another machine" starts closed', async () => {
  host();
  await open();
  const details = screen.getByText('From another machine').closest('details')!;
  expect(details.open).toBe(false);
  const field = screen.getByLabelText('What you type after ssh to reach this computer');
  expect(commands().filter((c) => c.startsWith('ssh '))).toEqual([]);
  fireEvent.change(field, { target: { value: '   ' } });
  expect(commands().filter((c) => c.startsWith('ssh '))).toEqual([]);
  fireEvent.change(field, { target: { value: '  -p 2222 me@host ' } });
  expect(commands().filter((c) => c.startsWith('ssh '))).toEqual(['ssh -N -L 8787:127.0.0.1:8787 -p 2222 me@host']);
});

test.each([
  ['http://localhost', 'ssh -N -L 80:localhost:80 me@host'],
  ['http://[::1]:9000', "ssh -N -L '9000:[::1]:9000' me@host"],
])('the tunnel of %s', async (base, command) => {
  setURL(`${base}/plugins/code-terminal/`);
  host();
  await open();
  fireEvent.change(screen.getByLabelText('What you type after ssh to reach this computer'), { target: { value: 'me@host' } });
  expect(commands()).toContain(command);
});

test('a non-loopback address gets no tunnel', async () => {
  setURL('http://192.168.1.5:8787/plugins/code-terminal/');
  host();
  await open();
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(commands().filter((c) => c.startsWith('ssh '))).toEqual([]);
  expect(text()).toContain('without a tunnel');
});

test('Check again repeats the check', async () => {
  let status = 500;
  const fetch = host({ sessions: () => new Response(JSON.stringify({ sessions: [] }), { status }) });
  await open();
  expect(fetch).toHaveBeenCalledTimes(2);
  status = 200;
  fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
  expect(checking()).not.toBeNull();
  await settle();
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(commands()).toContain('./cct ls');
});

// Invariant: a verdict belongs to the opening that asked for it.
test('a verdict asked for by an earlier opening does not show in the next', async () => {
  const waiting: ((r: Response) => void)[] = [];
  host({ sessions: () => new Promise<Response>((r) => { waiting.push(r); }) });
  const view = await open();
  view.rerender(dialog({ open: false }));
  view.rerender(dialog());
  await settle();
  await act(async () => { waiting[0](new Response(JSON.stringify({ sessions: [] }))); await new Promise((r) => setTimeout(r, 0)); });
  expect(checking()).not.toBeNull();
  expect(copies()).toEqual([]);
});

// Invariant: what the dialog says of cct is what cct.py says.
test('the Python version and the detach key are those of client/cct.py', async () => {
  host();
  await open();
  expect(text()).toContain(`Python ${/Python (\d+\.\d+) or later/.exec(cct)![1]} or later`);
  const key = /'--detach-key',.*default='ctrl-(.)'/.exec(cct)![1];
  expect(text()).toContain(`Ctrl+${key.toUpperCase()}`);
});

// Invariant: after Check again the focus stays in the dialog, on nothing that takes text, while the check runs and after any answer.
test.each<[string, () => Response]>([
  ['usable', () => new Response(JSON.stringify({ sessions: [] }))],
  ['behind a login', () => new Response('', { status: 401 })],
  ['unsure again', () => new Response('', { status: 500 })],
])('Check again keeps the focus in the dialog when the answer is %s', async (_name, second) => {
  let answer: (r: Response) => void = () => {};
  let asked = 0;
  host({ sessions: () => (++asked === 1 ? new Response('', { status: 500 }) : new Promise<Response>((r) => { answer = r; })) });
  await open();
  const inDialog = () => {
    const at = document.activeElement!;
    expect(document.querySelector('dialog')!.contains(at) && at.isConnected).toBe(true);
    expect(['INPUT', 'TEXTAREA']).not.toContain(at.tagName);
  };
  const again = screen.getByRole('button', { name: 'Check again' });
  again.focus();
  await act(async () => { fireEvent.click(again); });
  expect(checking()).not.toBeNull();
  inDialog();
  await act(async () => { answer(second()); await new Promise((r) => setTimeout(r, 0)); });
  expect(checking()).toBeNull();
  inDialog();
});

// Requests that stay unanswered until aborted, as `fetch`'s do; their signals.
function unanswered() {
  const signals: AbortSignal[] = [];
  vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_answer, reject) => {
    const signal = init.signal!;
    signals.push(signal);
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener('abort', () => reject(signal.reason));
  })));
  return signals;
}

// Invariant: closing the dialog aborts the requests of its pending check.
test('closing aborts the check', async () => {
  const signals = unanswered();
  const view = await open();
  expect(signals.map((s) => s.aborted)).toEqual([false, false]);
  view.rerender(dialog({ open: false }));
  expect(signals.map((s) => s.aborted)).toEqual([true, true]);
});

// Invariant: an aborted check's outcome never shows. `StrictMode`, as in main.tsx, supersedes the
// first check of an opening by a second in development builds.
test('a superseded check does not replace "Checking…"', async () => {
  const signals = unanswered();
  render(<StrictMode>{dialog()}</StrictMode>);
  await settle();
  expect(signals.map((s) => s.aborted)).toEqual([true, true, false, false]);
  expect(checking()).not.toBeNull();
  expect(screen.queryByRole('button', { name: 'Check again' })).toBeNull();
});
