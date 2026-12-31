// How to see these shells from an ordinary terminal with `cct` (docs/features.md).
// The commands are shown only for an address the check found cct can use.
import { useEffect, useRef, useState } from 'react';
import type { ProjectInfo } from '../api';
import { checkoutLabel, type Checkout } from '../checkout';
import { CommandLine } from '../dialog/CommandLine';
import { Modal } from '../dialog/Modal';
import { addressOf, isLoopback, shellWord, type Address } from './address';
import { checkAddress, type Verdict } from './check';
import { checkoutToOpen, shellToAttach } from './choose';

type Context = { active: Checkout | null; focusedShell: string | null; projects: ProjectInfo[] | null };
type Usable = Extract<Verdict, { kind: 'usable' }>;

function Tunnel({ endpoint }: { endpoint: string }) {
  const [target, setTarget] = useState('');
  const url = new URL(endpoint);
  if (!isLoopback(url.hostname)) {
    return <p>The commands above work on any machine that can open {endpoint}, without a tunnel. Anyone who can reach that address can control all of code-conductor, which has no login.</p>;
  }
  const port = url.port || '80';
  return (
    <>
      <p>On the other machine, open an SSH tunnel to this computer and leave it running. The commands above then work there as they are.</p>
      <label className="cct-field">
        <span>What you type after ssh to reach this computer</span>
        <input className="input" placeholder="me@my-computer" autoCapitalize="off" autoCorrect="off" autoComplete="off" spellCheck={false}
          value={target} onChange={(e) => setTarget(e.target.value)} />
      </label>
      {/* The field goes in as typed, so that it may hold options of ssh's. */}
      {target.trim() && <CommandLine command={`ssh -N -L ${shellWord(`${port}:${url.hostname}:${port}`)} ${target.trim()}`} />}
      <p>The tunnel opens all of code-conductor, not only these shells, and code-conductor has no login. Anyone who can use the tunnel can control it.</p>
    </>
  );
}

function Commands({ address: { endpoint, file }, verdict, active, focusedShell, projects }: Context & { address: Address; verdict: Usable }) {
  const flag = verdict.explicit ? ` --endpoint ${shellWord(endpoint)}` : '';
  const shell = shellToAttach(verdict.sessions, focusedShell, active);
  const target = checkoutToOpen(projects, active);
  return (
    <>
      <h3>Get it</h3>
      <p>You need Linux or macOS with Python 3.9 or later. In your own terminal, run:</p>
      <CommandLine command={`curl -fsSo cct ${shellWord(file)} && chmod +x cct`} />
      <p>Or download it here: <a className="button button-outline" href="cct.py" download="cct.py">Download cct.py</a></p>
      <p>Then, in the folder it was saved to, run:</p>
      {/* A copy made by `cat` is a new file: it does not take over the marks a browser puts on a download. */}
      <CommandLine command="cat cct.py > cct && chmod +x cct" />
      <p>If your browser saved it under another name, rename it to cct.py first.</p>

      <h3>Run it</h3>
      <p>In the same folder:</p>
      <CommandLine command={`./cct ls${flag}`} />
      <p>Lists the shells and their ids.</p>
      {shell ? (
        <>
          <CommandLine command={`./cct attach${flag} ${shellWord(shell.id)}`} />
          <p>{shell.id === focusedShell
            ? <>Shows the shell you have open here. It moves to your terminal; <strong>Reattach here</strong> on this page takes it back.</>
            : 'Shows a running shell. For a different one, use its id from the list.'}</p>
        </>
      ) : <p>No shell is running now. Once one is, <code>attach</code> with its id from the list shows it.</p>}
      {target ? (
        <>
          <CommandLine command={`./cct open${flag} ${shellWord(target.project)}${target.worktree === null ? '' : ` ${shellWord(target.worktree)}`}`} />
          <p>Opens a new shell in {checkoutLabel(target)}. For another project, use its name.</p>
        </>
      ) : <p>No project here can open a shell now.</p>}
      <p>Press <strong>Ctrl+]</strong> to leave. The shell keeps running.</p>
      <p>To run it as <code>cct</code> from any folder, move it to a folder on your PATH.</p>

      <h3>Address</h3>
      {verdict.explicit
        ? <p>This code-conductor is at {endpoint}, so the commands above name it with <code>--endpoint</code>. To leave that out, set the address once in your terminal:</p>
        : <p>cct uses this code-conductor's address, {endpoint}, by itself. For another one, add <code>--endpoint</code> and the address to a command, or set <code>CCT_ENDPOINT</code>. To set it back to this one:</p>}
      <CommandLine command={`export CCT_ENDPOINT=${shellWord(endpoint)}`} />

      <details>
        <summary>From another machine</summary>
        <Tunnel endpoint={endpoint} />
      </details>

      <h3>Good to know</h3>
      <ul>
        <li>A shell is shown in one place at a time: on this page or in your terminal.</li>
        <li>Don't attach to a shell from inside itself. Use a terminal outside this page.</li>
        <li>cct works with http addresses only and can't log in.</li>
      </ul>
    </>
  );
}

function Refused({ endpoint, verdict, onRetry }: { endpoint: string; verdict: Exclude<Verdict, Usable>; onRetry(): void }) {
  return (
    <>
      <p>
        {verdict.kind === 'https' && <>cct can't use this page's address. It works with http addresses only, and this page is open on {endpoint}.</>}
        {verdict.kind === 'login' && <>cct can't use this page's address. {endpoint} asks for a login, and cct can't log in.</>}
        {verdict.kind === 'nested' && <>cct can't use this page's address. This code-conductor runs inside another one, and cct can't use an address with /plugins/ in it.</>}
        {verdict.kind === 'unsure' && <>Could not check whether cct can use {endpoint}: {verdict.reason}. If this address asks for a login, cct can't use it.</>}
      </p>
      {verdict.kind === 'unsure' && <button type="button" className="button button-outline" onClick={onRetry}>Check again</button>}
      <p>Instead, open code-conductor at its own http address, on the machine it runs on, or on yours through an SSH tunnel to that machine. This dialog then shows the commands. Such a tunnel opens all of code-conductor, which has no login.</p>
    </>
  );
}

// Mounted only while the dialog is open: it checks on mounting.
function Content(context: Context) {
  const address = addressOf(window.location.href);
  const { endpoint, file } = address;
  const [attempt, setAttempt] = useState(0);
  const [verdict, setVerdict] = useState<Verdict | null>(null);
  const intro = useRef<HTMLParagraphElement>(null);
  // The pressed button goes away with its verdict, and would take the focus out of the dialog.
  const retry = () => {
    intro.current!.focus({ preventScroll: true });
    setAttempt((n) => n + 1);
  };
  useEffect(() => {
    const closed = new AbortController();
    setVerdict(null);
    void checkAddress({ endpoint, file }, closed.signal).then((v) => { if (!closed.signal.aborted) setVerdict(v); });
    return () => closed.abort();
  }, [endpoint, file, attempt]);

  return (
    <div className="cct">
      {/* Takes the focus: the dialog starts at its top, and no phone keyboard opens. */}
      <p ref={intro} tabIndex={-1} data-autofocus><code>cct</code> is a small program that shows a shell from this page in a terminal window on your computer. Use it if you prefer your own terminal. This page works without it.</p>
      {verdict === null && <p role="status">Checking whether cct can use this address…</p>}
      {verdict?.kind === 'usable' && <Commands address={address} verdict={verdict} {...context} />}
      {verdict && verdict.kind !== 'usable' && <Refused endpoint={endpoint} verdict={verdict} onRetry={retry} />}
    </div>
  );
}

export function CctDialog({ open, onClose, ...context }: Context & { open: boolean; onClose(): void }) {
  return (
    <Modal open={open} onClose={onClose} title="Use these shells from your own terminal">
      <Content {...context} />
      <div className="dialog-actions">
        <button type="button" className="button button-outline" onClick={onClose}>Close</button>
      </div>
    </Modal>
  );
}
