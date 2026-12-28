// One pane: an xterm.js terminal attached to a backend session, its header, and
// the session's state with Restart once it is over.
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import '@xterm/xterm/css/xterm.css';
import { clampTitle, SCROLLBACK_LINES, type AccessLevel } from '../../../shared/terminal.js';
import { createSession, isTimeout, isUnanswered, stopObserver, type Observer, type SessionInfo, type ShellOrigin } from '../api';
import { checkoutLabel, type Checkout } from '../checkout';
import { GivenName } from '../GivenName';
import type { Pane, SplitDir } from '../layout/tree';
import { moment } from '../moment';
import { AccessSwitch, accessLabel } from './AccessSwitch';
import { ExtraKeys } from './ExtraKeysBar';
import { keySequence, Modifiers, type ExtraKeyId } from './extraKeys';
import { watchKeyPresses } from './keyPresses';
import { attachClipboardKeys } from './keys';
import { terminalHasFocus } from '../popup/useMenuButton';
import { activateLink, linkTip, type LinkTip } from './links';
import { ObserverMenu } from './ObserverMenu';
import { PaneHeader } from './PaneHeader';
import { silenceQueryReplies } from './queryReplies';
import { connectSession, type ConnState, type Connection } from './socket';
import { disableTextAssist } from './softKeyboard';
import { attachTouchInput, type TouchInput } from './touchInput';
import { attachTouchScroll } from './touchScroll';
import { onThemeChange, terminalTheme, TERMINAL_FONT } from './theme';
import { useHeldLine } from './useHeldLine';
import { useTouchDevice } from './useTouchDevice';

// What a pane knows of its shell when it is closed; `running`: the shell is not over.
export type PaneShell = ShellOrigin & { running: boolean };

type Props = {
  checkout: Checkout;
  pane: Pane;
  // The shell's row in the polled listing; null while it has none.
  listed: SessionInfo | null;
  // The `moment` that listing's request started.
  listedAt: number;
  focused: boolean;
  onFocus(): void;
  onSplit(dir: SplitDir): void;
  // `null`: the backend has not said yet what shell this is.
  onClose(shell: PaneShell | null): void;
  onSessionReplaced(sessionId: string): void;
  // Resolves once the backend confirmed the level, with whether a listing started after that has arrived; rejects when it did not confirm.
  onSetAccess(level: AccessLevel): Promise<boolean>;
  onProblem(message: ReactNode): void;
};

// How long the stop of an observer may take.
const STOP_TIMEOUT_MS = 10_000;

// Whether a menu or dialog is open, anywhere on the page.
const popupOpen = () => document.querySelector('[role="menu"], dialog[open]') !== null;

function fontsReady(): Promise<unknown> {
  return document.fonts?.load(`13px ${TERMINAL_FONT}`).catch(() => undefined) ?? Promise.resolve();
}

function stateText(s: ConnState): string | null {
  switch (s.kind) {
    case 'connecting': case 'running': return null;
    case 'reconnecting': return 'reconnecting…';
    case 'detached': return 'this shell is open in another window';
    case 'exited': return s.signal ? `exited (signal ${s.signal})` : `exited (code ${s.code})`;
    case 'failed': return `failed: ${s.error}`;
    case 'ended': return 'ended';
  }
}

const isOver = (s: ConnState) => s.kind === 'exited' || s.kind === 'failed' || s.kind === 'ended';

// A level and the `moment` it was learned: heard from the socket, or the start of the listing that had it.
type Learned = { level: AccessLevel; at: number };

export function TerminalPane({ checkout, pane, listed, listedAt, focused, onFocus, onSplit, onClose, onSessionReplaced, onSetAccess, onProblem }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal | null>(null);
  const conn = useRef<Connection | null>(null);
  const touchInput = useRef<TouchInput | null>(null);
  const [state, setState] = useState<ConnState>({ kind: 'connecting' });
  const [title, setTitle] = useState('');
  // What the socket said: the shell's origin, its access level and the `moment` it was heard,
  // and whether the user has typed at its prompt.
  const [shell, setShell] = useState<ShellOrigin | null>(null);
  const [heard, setHeard] = useState<Learned | null>(null);
  // The newest level known, for what outlives a render.
  const newest = useRef<Learned | null>(null);
  const [lineOpen, setLineOpen] = useState(false);
  // Who observes, as the socket says; null while it says nothing.
  const [heardObservers, setHeardObservers] = useState<Observer[] | null>(null);
  const [tip, setTip] = useState<LinkTip>(null);
  const [size, setSize] = useState({ cols: 0, rows: 0 });
  const [restartError, setRestartError] = useState<string | null>(null);
  const [restarting, setRestarting] = useState(false);
  const [opened, setOpened] = useState<Terminal | null>(null);
  const [mods] = useState(() => new Modifiers());
  const touch = useTouchDevice();

  useEffect(() => {
    const sessionId = pane.sessionId;
    setShell(null);
    setHeard(null);
    setLineOpen(false);
    setHeardObservers(null);
    if (!sessionId) {
      setState({ kind: 'ended' });
      return;
    }
    const hover = (e: MouseEvent, uri: string) => setTip(linkTip(e, uri));
    const leave = () => setTip(null);
    const t = new Terminal({
      fontFamily: TERMINAL_FONT,
      fontSize: 13,
      scrollback: SCROLLBACK_LINES,
      cursorBlink: true,
      theme: terminalTheme(),
      // OSC 8 links: same policy as web links; non-http(s) schemes stay off.
      linkHandler: { activate: (e, uri) => { activateLink(e, uri); }, hover, leave, allowNonHttpProtocols: false },
    });
    const fit = new FitAddon();
    t.loadAddon(fit);
    t.loadAddon(new WebLinksAddon((e, uri) => { activateLink(e, uri); }, { hover, leave }));
    attachClipboardKeys(t);
    term.current = t;
    let disposed = false;
    let last = '';
    const measure = () => {
      try { fit.fit(); } catch { /* not laid out yet */ }
      setSize({ cols: t.cols, rows: t.rows });
      return { cols: t.cols, rows: t.rows };
    };
    silenceQueryReplies(t);
    const pressed = watchKeyPresses(t);
    t.onData((d) => {
      // A pending bare-Backspace DEL goes out first, so it lands before these bytes.
      touchInput.current?.flush();
      if (touchInput.current?.sending === 'bare') {
        // The synthetic DEL is not a keystroke: no modifier applies to it, and an armed one stays armed.
        conn.current?.sendInput(d, true);
        return;
      }
      const out = mods.apply(d);
      // A modifier changed the bytes, so the touch field no longer matches the shell line.
      if (out !== d) touchInput.current?.clear();
      conn.current?.sendInput(out, !!touchInput.current?.sending || pressed());
    });
    // Only mouse reports in the old encoding come here.
    t.onBinary((d) => conn.current?.sendInput(Uint8Array.from(d, (c) => c.charCodeAt(0)), false));
    t.onTitleChange((s) => setTitle(clampTitle(s)));
    void fontsReady().then(() => {
      if (disposed || !host.current) return;
      t.open(host.current);
      disableTextAssist(t.textarea);
      setOpened(t);
      const s = measure();
      last = `${s.cols}x${s.rows}`;
      conn.current = connectSession(sessionId, () => ({ cols: t.cols, rows: t.rows }), {
        onHello: (_state, initialTitle) => {
          t.reset();
          setTitle(clampTitle(initialTitle));
        },
        onShell: setShell,
        onAccess: (level) => {
          newest.current = { level, at: moment() };
          setHeard(newest.current);
        },
        onUserLine: setLineOpen,
        onObservers: setHeardObservers,
        onBytes: (d) => t.write(d),
        onState: setState,
      }, terminalTheme);
    });
    const ro = new ResizeObserver(() => {
      if (!conn.current) return;
      const s = measure();
      const key = `${s.cols}x${s.rows}`;
      if (key !== last) {
        last = key;
        conn.current.resize(s.cols, s.rows);
      }
    });
    if (host.current) ro.observe(host.current);
    const offTheme = onThemeChange(() => {
      t.options.theme = terminalTheme();
      conn.current?.sendColors();
    });
    return () => {
      disposed = true;
      ro.disconnect();
      offTheme();
      conn.current?.close();
      conn.current = null;
      t.dispose();
      term.current = null;
      setOpened(null);
    };
  }, [pane.sessionId, mods]);

  useEffect(() => {
    if (!touch || !opened) return;
    const attached = attachTouchInput(opened);
    touchInput.current = attached;
    const scroll = body.current ? attachTouchScroll(opened, body.current) : null;
    return () => {
      scroll?.dispose();
      attached.dispose();
      touchInput.current = null;
    };
  }, [touch, opened]);

  // `state.kind`: Restart and Reattach here go away with the focus they had. An open menu or
  // dialog keeps the keys, which would otherwise go to the shell; closing it says where focus goes.
  useEffect(() => {
    if (focused && !popupOpen()) (touchInput.current ?? term.current)?.focus();
  }, [focused, state.kind, opened, touch]);

  function sendExtraKey(id: ExtraKeyId) {
    onFocus();
    if (id === 'ctrl' || id === 'alt') {
      mods.tap(id);
      return;
    }
    const t = term.current;
    if (t?.element) {
      t.input(keySequence(id, t.modes.applicationCursorKeysMode));
      touchInput.current?.clear();
    }
  }

  async function restart() {
    setRestarting(true);
    setRestartError(null);
    try {
      const id = await createSession(checkout, { cols: size.cols || 80, rows: size.rows || 24 });
      onSessionReplaced(id);
    } catch (e) {
      setRestartError((e as Error).message);
    } finally {
      setRestarting(false);
    }
  }

  const origin = shell ?? listed;
  const agentName = origin?.openedBy === 'agent' ? origin.name ?? '' : null;
  // The newest information wins. A socket can be dead long before it closes, so a level heard
  // gives way to any listing started after it; an older listing never replaces it.
  const known = heard && heard.at > listedAt ? heard : listed && { level: listed.access, at: listedAt };
  newest.current = known;
  const access = known?.level ?? null;
  const held = useHeldLine(lineOpen && access === 'type' && state.kind === 'running');
  const shownTitle = title || (agentName === null ? checkoutLabel(checkout) : '');

  // The answer sets no level, since it may come after a newer one: the socket and the listing
  // bring it. The user is told unless the chosen level is the newest known, learned since the change was sent.
  async function changeAccess(level: AccessLevel) {
    const name = <GivenName>{agentName || shownTitle}</GivenName>;
    const sent = moment();
    const holds = () => newest.current?.level === level && newest.current.at > sent;
    try {
      const listedAfter = await onSetAccess(level);
      if (!listedAfter && !holds()) {
        onProblem(<>Agent access changed for {name} to “{accessLabel(level)}”, but the list of shells could not be loaded: the switch may show the old level until it is.</>);
      }
    } catch (e) {
      if (holds()) return;
      onProblem(isUnanswered(e)
        ? `No answer${isTimeout(e) ? ' in time' : ''}. The switch shows the last confirmed level.`
        : <>Agent access not changed for {name}{newest.current && <>: still “{accessLabel(newest.current.level)}”</>}. {e instanceof Error ? e.message : String(e)}</>);
    }
  }

  const observers = heardObservers ?? listed?.observers ?? [];
  const focusTerminal = () => (touchInput.current ?? term.current)?.focus();
  // Who the terminal is paused for; told only while the pane is attached to a running shell.
  const paused = heardObservers && state.kind === 'running' ? heardObservers.filter((o) => o.paused) : [];

  const bannerId = useId();
  // Whether the press on a banner's button took focus from the terminal.
  const bannerFromTerminal = useRef(false);

  async function stopObserving(observer: Observer) {
    try {
      await stopObserver(pane.sessionId!, observer.id, AbortSignal.timeout(STOP_TIMEOUT_MS));
    } catch (e) {
      const name = <GivenName>{observer.label}</GivenName>;
      onProblem(isUnanswered(e)
        ? <>No answer{isTimeout(e) ? ' in time' : ''}: {name} may still be observing.</>
        : <>Observing not stopped for {name}. {e instanceof Error ? e.message : String(e)}</>);
    }
  }

  const note = stateText(state);
  return (
    <section
      className={`pane${focused ? ' pane-focused' : ''}`}
      aria-label={agentName === null ? `Shell: ${shownTitle}` : `Agent shell: ${agentName}`}
      data-pane-id={pane.id}
      data-session-id={pane.sessionId ?? ''}
      data-state={state.kind}
      data-cols={size.cols}
      data-rows={size.rows}
      onFocusCapture={onFocus}
      onMouseDown={onFocus}
    >
      <PaneHeader agentName={agentName} title={shownTitle} held={held} onSplit={onSplit}
        onClose={() => onClose(shell && { ...shell, running: !isOver(state) })}
        observers={observers.length > 0 && (
          <ObserverMenu key={`observers-${pane.sessionId}`} observers={observers} onStop={(o) => void stopObserving(o)} onFocusTerminal={focusTerminal} />
        )}
        access={access && (
          <AccessSwitch key={pane.sessionId} level={access} held={held} onChange={changeAccess}
            onFocusTerminal={focusTerminal} />
        )} />
      <div className="pane-body" ref={body}>
        <div className="pane-terminal" ref={host} />
        {note && (
          <div className={`pane-state pane-state-${state.kind}`} role="status">
            <span>{note}</span>
            {isOver(state) && (
              <button type="button" className="button button-default" disabled={restarting} onClick={() => void restart()}>Restart</button>
            )}
            {state.kind === 'detached' && (
              <button type="button" className="button button-outline" onClick={() => conn.current?.reattach()}>Reattach here</button>
            )}
            {restartError && <span className="pane-error">{restartError}</span>}
          </div>
        )}
        {paused.length > 0 && (
          <div className="pane-banners">
            {paused.map((o) => (
              <div key={o.id} className="pane-state pane-state-paused" role="status">
                <span id={`${bannerId}-${o.id}`}><strong>Paused:</strong> waiting for <bdi>{o.label}</bdi> to read the output. Keys may wait until it resumes.</span>
                <button type="button" className="button button-outline" aria-describedby={`${bannerId}-${o.id}`}
                  onPointerDown={() => { bannerFromTerminal.current = terminalHasFocus(); }}
                  onClick={(e) => {
                    // The button goes: the terminal gets focus back, or takes it from a keyboard user.
                    if (e.detail === 0 || bannerFromTerminal.current) focusTerminal();
                    void stopObserving(o);
                  }}>Stop observing</button>
              </div>
            ))}
          </div>
        )}
        {tip && <div className="link-tip" role="tooltip" style={{ left: tip.x + 12, top: tip.y + 12 }}>{tip.text}</div>}
      </div>
      {touch && <ExtraKeys mods={mods} onKey={sendExtraKey} />}
    </section>
  );
}
