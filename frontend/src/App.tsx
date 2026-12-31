// The page: a tab bar of open checkouts over the active checkout's split layout.
// Route state is `?project=<name>[&worktree=<name>]`; layouts persist per checkout on the backend.
// code-conductor's row menus arrive as `?ccProject=&ccWorktree=` and are turned into that route.
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { AgentNotice } from './agents/AgentNotice';
import { useAgentShells } from './agents/useAgentShells';
import * as api from './api';
import { CctDialog } from './cct/CctDialog';
import { availabilityNote, checkoutKey, checkoutLabel, checkoutPresence, goneReason, sameCheckout, type Checkout } from './checkout';
import { ConfirmDialog } from './dialog/ConfirmDialog';
import { killWarning } from './dialog/killWarning';
import { GivenName } from './GivenName';
import { SplitView } from './layout/SplitView';
import { close, focusAfterClose, newPane, panes, setRatio, split, updatePane, type Pane, type SplitDir } from './layout/tree';
import { useLayouts } from './layout/useLayouts';
import { useShellLink } from './link/useShellLink';
import { useMenuTarget } from './menu/useMenuTarget';
import { CheckoutPicker } from './picker/CheckoutPicker';
import { useSessions } from './sessions/useSessions';
import { TabBar } from './tabs/TabBar';
import { useTabShortcuts } from './tabs/useTabShortcuts';
import { useTabs } from './tabs/useTabs';
import { TerminalPane, type PaneShell } from './terminal/TerminalPane';
import type { ProjectInfo, SessionInfo } from './api';

// A new session's size until its pane attaches with the real one.
const INITIAL_SIZE = { cols: 80, rows: 24 };
// Narrower than this, a shown shell goes below the focused pane: two side by side would be unusable.
const SIDE_BY_SIDE_QUERY = '(min-width: 40rem)';

type Confirm = { title: ReactNode; body: ReactNode; confirmLabel: string; run(): void };

export function App() {
  const [projects, setProjects] = useState<ProjectInfo[] | null>(null);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const [fatal, setFatal] = useState<api.ApiError | null>(null);
  const [notice, setNotice] = useState<ReactNode>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [cctOpen, setCctOpen] = useState(false);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [focused, setFocused] = useState<Record<string, string | null>>({});
  const focusedRef = useRef(focused);
  // Checkouts whose first shell is being created, so the empty state cannot start a second.
  const [starting, setStarting] = useState<ReadonlySet<string>>(() => new Set());
  const startingRef = useRef(starting);

  const report = useCallback((e: unknown) => setNotice(e instanceof Error ? e.message : String(e)), []);
  const { tabs, ref: tabsRef, dispatch, active } = useTabs();
  const isOpen = useCallback((c: Checkout) => tabsRef.current.open.some((t) => sameCheckout(t, c)), [tabsRef]);
  const layouts = useLayouts(isOpen, report);
  const { ensureLayout, mutate } = layouts;
  const { sessions, listedAt, refresh: refreshSessions, setAccess, kill, markKilled, isKilled } = useSessions(projects !== null);

  const loadProjects = useCallback(async (initial: boolean) => {
    try {
      setProjects(await api.listProjects());
      setProjectsError(null);
    } catch (e) {
      if (initial && e instanceof api.ApiError) setFatal(e);
      else {
        setProjectsError(e instanceof Error ? e.message : String(e));
        if (initial) report(e);
      }
    }
  }, [report]);
  useEffect(() => { void loadProjects(true); }, [loadProjects]);

  const setFocus = useCallback((c: Checkout, paneId: string | null) => {
    focusedRef.current = { ...focusedRef.current, [checkoutKey(c)]: paneId };
    setFocused(focusedRef.current);
  }, []);

  const markStarting = useCallback((key: string, on: boolean) => {
    const next = new Set(startingRef.current);
    if (on) next.add(key); else next.delete(key);
    startingRef.current = next;
    setStarting(next);
  }, []);

  // The active checkout's layout is loaded, and a pane of it focused.
  const activeKey = active ? checkoutKey(active) : null;
  useEffect(() => {
    if (!active) return;
    ensureLayout(active).then(() => {
      // The layout as it is now: a shell shown meanwhile has a pane, and its focus.
      const t = layouts.ref.current[checkoutKey(active)] ?? null;
      const f = focusedRef.current[checkoutKey(active)];
      if (!f || !panes(t).some((p) => p.id === f)) setFocus(active, panes(t)[0]?.id ?? null);
    }, report);
  }, [activeKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const activate = useCallback((index: number) => dispatch({ type: 'activateIndex', index }), [dispatch]);
  const tabCount = useCallback(() => tabsRef.current.open.length, [tabsRef]);

  // Puts `pane` next to the focused pane of `c` (or as its only pane), unless its
  // shell has a pane by then, and focuses the shell's pane.
  const place = useCallback(async (c: Checkout, pane: Pane) => {
    const tree = await ensureLayout(c);
    const at = tree && (panes(tree).find((p) => p.id === focusedRef.current[checkoutKey(c)]) ?? panes(tree).at(-1));
    const dir = window.matchMedia(SIDE_BY_SIDE_QUERY).matches ? 'row' : 'col';
    const shown = () => panes(layouts.ref.current[checkoutKey(c)] ?? null).find((p) => p.sessionId === pane.sessionId);
    mutate(c, (t) => (shown() ? t : t && at ? split(t, at.id, dir, pane) : pane));
    const now = shown();
    if (now) setFocus(c, now.id);
  }, [ensureLayout, mutate, setFocus, layouts.ref]);

  // A session opened in `c`; null when `c`'s tab was closed meanwhile, in which
  // case the new shell is killed at once (no shell lives without a tab).
  const createIn = useCallback(async (c: Checkout): Promise<string | null> => {
    const id = await api.createSession(c, INITIAL_SIZE);
    if (isOpen(c)) return id;
    api.killSession(id).catch(report);
    return null;
  }, [isOpen, report]);

  // The only first-shell path; a second call for the same checkout is ignored until the first settles.
  const newShell = useCallback(async (c: Checkout) => {
    const key = checkoutKey(c);
    if (startingRef.current.has(key)) return;
    markStarting(key, true);
    try {
      const id = await createIn(c);
      if (id === null) return;
      await place(c, newPane(id));
      void refreshSessions();
    } catch (e) { report(e); } finally { markStarting(key, false); }
  }, [createIn, place, refreshSessions, report, markStarting]);

  const splitPane = useCallback(async (c: Checkout, pane: Pane, dir: SplitDir) => {
    try {
      const id = await createIn(c);
      if (id === null) return;
      const added = newPane(id);
      mutate(c, (t) => (t ? split(t, pane.id, dir, added) : added));
      setFocus(c, added.id);
      void refreshSessions();
    } catch (e) { report(e); }
  }, [createIn, mutate, setFocus, refreshSessions, report]);

  const closePane = useCallback((c: Checkout, pane: Pane) => {
    const tree = layouts.ref.current[checkoutKey(c)] ?? null;
    // Closed already, or restarted with another shell, while the user was asked.
    if (!tree || !panes(tree).some((p) => p.id === pane.id && p.sessionId === pane.sessionId)) return;
    if (pane.sessionId) kill(pane.sessionId);
    setFocus(c, focusAfterClose(tree, pane.id));
    mutate(c, (t) => (t ? close(t, pane.id) : null));
  }, [layouts.ref, mutate, kill, setFocus]);

  // Asks first when the pane's shell runs and an agent opened it. A shell the pane
  // knows nothing of yet is looked up, and asked about when that fails.
  const requestClosePane = useCallback(async (c: Checkout, pane: Pane, known: PaneShell | null) => {
    let shell = known;
    let unknown = false;
    if (!shell && pane.sessionId) {
      try {
        const row = (await api.listSessions()).find((s) => s.id === pane.sessionId);
        shell = row ? { openedBy: row.openedBy, name: row.name, running: row.state.kind === 'running' } : null;
      } catch { unknown = true; }
    }
    const run = () => closePane(c, pane);
    if (unknown) setConfirm({ title: 'Close this shell?', body: 'An agent may have opened it. Closing it kills what runs in it.', confirmLabel: 'Kill shell', run });
    else if (shell?.openedBy === 'agent' && shell.running) {
      setConfirm({ title: <>Close <GivenName>{shell.name}</GivenName>?</>, body: 'An agent opened this shell. Closing it kills what runs in it.', confirmLabel: 'Kill shell', run });
    } else run();
  }, [closePane]);

  const replaceSession = useCallback((c: Checkout, pane: Pane, sessionId: string) => {
    if (!isOpen(c)) {
      api.killSession(sessionId).catch(report);
      return;
    }
    if (pane.sessionId) kill(pane.sessionId);
    mutate(c, (t) => (t ? updatePane(t, pane.id, { sessionId }) : t));
    void refreshSessions();
  }, [isOpen, mutate, kill, refreshSessions, report]);

  // Opens the tab of each shell's checkout and gives the shell a pane, or focuses the
  // one it has. Never starts a shell.
  const showShells = useCallback(async (rows: SessionInfo[]) => {
    try {
      for (const row of rows) {
        const c = { project: row.project, worktree: row.worktree };
        dispatch({ type: 'open', checkout: c });
        await place(c, newPane(row.id));
      }
    } catch (e) { report(e); }
  }, [dispatch, place, report]);

  // Gives every live session of `c` that no pane shows a pane. Never automatic:
  // the layout is the user's.
  const showHidden = useCallback(async (c: Checkout, ids: string[]) => {
    try { for (const id of ids) await place(c, newPane(id)); } catch (e) { report(e); }
  }, [place, report]);

  // Closes the tabs of `cs`: each checkout's shells are killed by the backend
  // first, and a tab only goes away once that has succeeded.
  const closeCheckouts = useCallback(async (cs: Checkout[]) => {
    for (const c of cs) {
      layouts.hold(c);
      try {
        await api.closeCheckout(c);
      } catch (e) {
        layouts.release(c);
        report(e);
        continue;
      }
      markKilled(sessions.filter((s) => sameCheckout(s, c)).map((s) => s.id));
      const { [checkoutKey(c)]: _gone, ...rest } = focusedRef.current;
      focusedRef.current = rest;
      setFocused(rest);
      const index = tabsRef.current.open.findIndex((t) => sameCheckout(t, c));
      dispatch({ type: 'close', index });
      layouts.drop(c);
    }
    void refreshSessions();
  }, [layouts, markKilled, sessions, tabsRef, dispatch, refreshSessions, report]);

  // Asks first when a target checkout has running shells; the list is fetched
  // fresh because the polled list may be stale (a failed fetch asks anyway).
  const requestClose = useCallback(async (cs: Checkout[]) => {
    let running: SessionInfo[] | null;
    try {
      const list = await api.listSessions();
      running = list.filter((s) => s.state.kind === 'running' && !isKilled(s.id) && cs.some((c) => sameCheckout(s, c)));
    } catch { running = null; }
    const run = () => void closeCheckouts(cs);
    if (running?.length === 0) run();
    else {
      const title = cs.length === 1 ? `Close ${checkoutLabel(cs[0])}?` : `Close ${cs.length} tabs?`;
      setConfirm({ title, body: killWarning(running), confirmLabel: 'Kill shells and close', run });
    }
  }, [closeCheckouts, isKilled]);

  // `list` is the listing to judge availability by; the menu passes a fresher one than the closure's.
  const pick = useCallback(async (c: Checkout, list: ProjectInfo[] | null = projects) => {
    dispatch({ type: 'open', checkout: c });
    try {
      const tree = await ensureLayout(c);
      const presence = checkoutPresence(list, c);
      const blocked = presence.kind === 'present' && presence.project.terminal.state === 'unavailable';
      if (tree === null && isOpen(c) && !blocked) await newShell(c);
    } catch (e) { report(e); }
  }, [dispatch, ensureLayout, projects, isOpen, newShell, report]);

  const commitProjects = useCallback((list: ProjectInfo[]) => {
    setProjects(list);
    setProjectsError(null);
  }, []);
  const cancelMenuRef = useRef(() => {});
  const { opening, cancel: cancelLink } = useShellLink({
    active: () => tabsRef.current.open[tabsRef.current.active] ?? null,
    refresh: () => api.listSessions(),
    isKilled,
    show: (shell) => void showShells([shell]),
    report: setNotice,
    supersede: () => cancelMenuRef.current(),
  });
  const { pending, cancel: cancelMenu } = useMenuTarget({
    active: () => tabsRef.current.open[tabsRef.current.active] ?? null,
    activateOpen: (c) => {
      const index = tabsRef.current.open.findIndex((t) => sameCheckout(t, c));
      if (index === -1) return false;
      dispatch({ type: 'activateIndex', index });
      return true;
    },
    // Asked once per menu target, which takes the place of a link still being looked up.
    refresh: () => { cancelLink(); return api.listProjects(); },
    commit: commitProjects,
    open: (c, list) => void pick(c, list),
    report: (m) => setNotice(m),
  });

  cancelMenuRef.current = cancelMenu;
  // The user's own tab actions drop whatever is still opening; the menu's and a link's own switches never do.
  const cancelOpening = useCallback(() => { cancelMenu(); cancelLink(); }, [cancelMenu, cancelLink]);

  const agentShells = useAgentShells({ sessions, tabs: tabs.open, layouts: layouts.layouts, ensureLayout });
  const showAgentShells = (rows: SessionInfo[]) => { cancelOpening(); void showShells(rows); };
  const showAgentShellsOf = (c: Checkout) => { const { running, ended } = agentShells.hiddenIn(c); showAgentShells([...running, ...ended]); };
  const dismissNotice = (focused: boolean) => {
    agentShells.dismiss(agentShells.shell!.id);
    // The last notice takes the focused button with it.
    if (focused && agentShells.more === 0) document.querySelector<HTMLElement>('.tabbar [role="tab"][aria-selected="true"]')?.focus();
  };

  const closeTab = (index: number) => { cancelOpening(); const c = tabs.open[index]; if (c) void requestClose([c]); };
  const closeOthers = (index: number) => { cancelOpening(); void requestClose(tabs.open.filter((_, i) => i !== index)); };

  const userActivate = useCallback((index: number) => { cancelOpening(); activate(index); }, [cancelOpening, activate]);
  useTabShortcuts(tabCount, userActivate);

  const openPicker = () => { setPickerOpen(true); void loadProjects(false); };

  if (fatal) {
    return (
      <main className="page">
        <h1>Code Terminal</h1>
        <p>{fatal.code === 'HOST_UNAVAILABLE' || fatal.code === 'REQUEST_REFUSED'
          ? 'This page needs code-conductor behind it: open it through code-conductor.'
          : fatal.message}</p>
      </main>
    );
  }

  const tree = activeKey ? layouts.layouts[activeKey] : undefined;
  const presence = checkoutPresence(projects, active ?? { project: '', worktree: null });
  const gone = active ? goneReason(presence) : null;
  const terminal = presence.kind === 'present' || presence.kind === 'worktree-gone' ? presence.project.terminal : null;
  const note = terminal ? availabilityNote(terminal) : null;
  const unavailable = terminal?.state === 'unavailable';
  const hidden = active && tree !== undefined
    ? sessions.filter((s) => s.openedBy === 'user' && sameCheckout(s, active) && !panes(tree).some((p) => p.sessionId === s.id)).map((s) => s.id)
    : [];
  // The active tab's shells stay detached until it is known which tab is wanted.
  const waiting = pending !== null || opening;
  const agentsHere = active ? agentShells.hiddenIn(active) : { running: [], ended: [] };
  const agentsHereCount = agentsHere.running.length + agentsHere.ended.length;
  const focusedShell = (activeKey && panes(tree ?? null).find((p) => p.id === focused[activeKey])?.sessionId) || null;

  return (
    <div className="app">
      <TabBar tabs={tabs.open} active={tabs.active} onError={report}
        goneReason={(c) => goneReason(checkoutPresence(projects, c))}
        agentShells={(c) => { const { running, ended } = agentShells.hiddenIn(c); return { running: running.length, ended: ended.length }; }}
        onShowAgentShells={(i) => showAgentShellsOf(tabs.open[i])}
        onActivate={userActivate} onClose={closeTab} onCloseOthers={closeOthers} onOpenPicker={openPicker} onOpenCct={() => setCctOpen(true)} />
      <main className="workspace">
        {notice && (
          <div className="alert" role="alert">
            <span>{notice}</span>
            <button type="button" className="icon-button" aria-label="Dismiss" onClick={() => setNotice(null)}>×</button>
          </div>
        )}
        {agentShells.shell && (
          <AgentNotice shell={agentShells.shell} more={agentShells.more} onShow={() => showAgentShells([agentShells.shell!])} onDismiss={dismissNotice} />
        )}
        {pending && (
          <div className="empty" role="status">
            <p>Opening {checkoutLabel(pending)}…</p>
          </div>
        )}
        {!pending && opening && (
          <div className="empty" role="status">
            <p>Opening the linked shell…</p>
          </div>
        )}
        {!waiting && !active && (
          <div className="empty">
            <p>No checkout open.</p>
            <button type="button" className="button button-default" onClick={openPicker}>Open a checkout</button>
          </div>
        )}
        {!waiting && active && gone && (
          <div className="banner" role="status">
            <span>{checkoutLabel(active)} no longer exists in code-conductor ({gone}). Its shells keep running until you close this tab.</span>
            <button type="button" className="button button-outline" onClick={() => closeTab(tabs.active)}>Close tab</button>
          </div>
        )}
        {!waiting && active && hidden.length > 0 && (
          <div className="banner" role="status">
            <span>{hidden.length} {hidden.length === 1 ? 'shell' : 'shells'} in this checkout {hidden.length === 1 ? 'is' : 'are'} not in this layout.</span>
            <button type="button" className="button button-outline" onClick={() => void showHidden(active, hidden)}>Show</button>
          </div>
        )}
        {!waiting && active && tree === null && (agentsHereCount > 0 || hidden.length === 0) && (
          <div className="empty">
            {agentsHereCount > 0
              ? <p>No shell shown in {checkoutLabel(active)}. Agents opened {agentsHereCount} here.</p>
              : <p>No shells in {checkoutLabel(active)} yet.</p>}
            <div className="empty-actions">
              {agentsHereCount > 0 && <button type="button" className="button button-default" onClick={() => showAgentShellsOf(active)}>Show</button>}
              <button type="button" className={`button ${agentsHereCount > 0 ? 'button-outline' : 'button-default'}`} disabled={unavailable || starting.has(activeKey!)} onClick={() => void newShell(active)}>New shell</button>
            </div>
            {note && <p className="empty-note">{note}</p>}
          </div>
        )}
        {!waiting && active && tree && (
          <SplitView
            key={activeKey}
            tree={tree}
            onRatio={(path, r) => mutate(active, (t) => (t ? setRatio(t, path, r) : t))}
            renderPane={(pane) => (
              <TerminalPane
                key={pane.id}
                checkout={active}
                pane={pane}
                listed={sessions.find((s) => s.id === pane.sessionId) ?? null}
                listedAt={listedAt}
                focused={pane.id === focused[activeKey!]}
                onFocus={() => setFocus(active, pane.id)}
                onSplit={(dir) => void splitPane(active, pane, dir)}
                onClose={(shell) => void requestClosePane(active, pane, shell)}
                onSessionReplaced={(id) => replaceSession(active, pane, id)}
                onSetAccess={(level) => setAccess(pane.sessionId!, level)}
                onProblem={setNotice}
              />
            )}
          />
        )}
      </main>
      <CheckoutPicker open={pickerOpen} projects={projects} error={projectsError} sessions={sessions}
        onRetry={() => void loadProjects(false)} onOpen={(c) => { cancelOpening(); void pick(c); }} onClose={() => setPickerOpen(false)} />
      <CctDialog open={cctOpen} active={active} focusedShell={focusedShell} projects={projects} onClose={() => setCctOpen(false)} />
      {confirm && (
        <ConfirmDialog
          title={confirm.title}
          body={confirm.body}
          confirmLabel={confirm.confirmLabel}
          onCancel={() => setConfirm(null)}
          onConfirm={() => { setConfirm(null); confirm.run(); }} />
      )}
    </div>
  );
}
