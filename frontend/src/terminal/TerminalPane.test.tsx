import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { SessionInfo } from '../api';
import type { ConnHandlers, ConnState } from './socket';

const termModes = { applicationCursorKeysMode: false };
const termInput = vi.fn((d: string) => dataListener?.(d));
let dataListener: ((d: string) => void) | null = null;
const dataFns = new Set<(d: string) => void>();

// xterm needs a real layout engine; the pane's contract is tested against stand-ins.
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80; rows = 24; options: Record<string, unknown> = {};
    parser = { registerCsiHandler() {}, registerDcsHandler() {}, registerOscHandler() {} };
    modes = termModes; element: HTMLElement | undefined; textarea: HTMLTextAreaElement | undefined;
    loadAddon() {} write() {} reset() {} dispose() {}
    focus() { this.textarea?.focus(); }
    open(el: HTMLElement) {
      this.element = el;
      this.textarea = document.createElement('textarea');
      this.textarea.className = 'xterm-helper-textarea';
      el.appendChild(this.textarea);
    }
    input = termInput;
    onSelectionChange() { return { dispose() {} }; }
    onRender() { return { dispose() {} }; }
    onData(fn: (d: string) => void) {
      dataFns.add(fn);
      dataListener = (d) => dataFns.forEach((f) => f(d));
      return { dispose() { dataFns.delete(fn); } };
    } onBinary() { return { dispose() {} }; }
    onTitleChange(fn: (t: string) => void) { titleListener = fn; return { dispose() {} }; }
    attachCustomKeyEventHandler() {} getSelection() { return ''; } hasSelection() { return false; } paste() {}
  },
}));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() {} proposeDimensions() { return { cols: 80, rows: 24 }; } } }));
vi.mock('@xterm/addon-web-links', () => ({ WebLinksAddon: class {} }));

let handlers: ConnHandlers | null = null;
let titleListener: ((t: string) => void) | null = null;
const reattach = vi.fn();
const sendInput = vi.fn();
const sendColors = vi.fn();
vi.mock('./socket', () => ({
  connectSession: (_id: string, _size: unknown, h: ConnHandlers) => { handlers = h; return { sendInput, resize() {}, sendColors, close() {}, reattach }; },
}));

const { TerminalPane } = await import('./TerminalPane');
const { moment } = await import('../moment');
const { TabMenu } = await import('../tabs/TabMenu');
const { ConfirmDialog } = await import('../dialog/ConfirmDialog');
const { EXTRA_KEYS } = await import('./extraKeys');
const { HELD_HINT_DELAY_MS } = await import('./useHeldLine');
const { EMPTY_LINE, feedLine, lineText } = await import('../../../harness/mobile-input/captureLog');
const { TITLE_MAX_CHARS } = await import('../../../shared/terminal.js');

const fetchMock = vi.fn();

const mqlListeners = new Set<() => void>();
let mqlMatches = false;
const matchMediaMock = vi.fn((_q: string) => ({
  get matches() { return mqlMatches; },
  addEventListener: (_t: string, fn: () => void) => { mqlListeners.add(fn); },
  removeEventListener: (_t: string, fn: () => void) => { mqlListeners.delete(fn); },
}));
function stubMatchMedia(matches: boolean) {
  mqlMatches = matches;
  mqlListeners.clear();
  matchMediaMock.mockClear();
  vi.stubGlobal('matchMedia', matchMediaMock);
}

beforeEach(() => {
  handlers = null;
  titleListener = null;
  dataListener = null;
  dataFns.clear();
  termModes.applicationCursorKeysMode = false;
  sendInput.mockClear();
  sendColors.mockClear();
  termInput.mockClear();
  stubMatchMedia(false);
  reattach.mockClear();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
});
afterEach(() => vi.unstubAllGlobals());

const pane = { kind: 'pane' as const, id: 'p1', sessionId: '0b7c1f5e' };

const row = (o: Partial<SessionInfo> = {}): SessionInfo => ({
  id: pane.sessionId, ordinal: 1, project: 'alpha', worktree: 'feature', state: { kind: 'running' }, title: '',
  access: 'private', openedBy: 'user', name: null, observers: [], ...o,
});

// Gives the last rendered pane other props.
let update: (now: Partial<React.ComponentProps<typeof TerminalPane>>) => void;

function renderPane(onSessionReplaced = vi.fn(), onFocus: () => void = () => {}, more: Partial<React.ComponentProps<typeof TerminalPane>> = {}) {
  const element = (now: typeof more) => <TerminalPane checkout={{ project: 'alpha', worktree: 'feature' }} pane={pane} listed={null} listedAt={0} focused onFocus={onFocus} onSplit={() => {}} onClose={() => {}}
    onSessionReplaced={onSessionReplaced} onSetAccess={async () => true} onProblem={() => {}} {...more} {...now} />;
  const { rerender } = render(element({}));
  update = (now) => rerender(element(now));
  return onSessionReplaced;
}

async function enter(state: ConnState) {
  await waitFor(() => expect(handlers).not.toBeNull());
  act(() => handlers!.onState(state));
}

describe('TerminalPane', () => {
  test.each<[string, ConnState]>([
    ['ended', { kind: 'ended' }],
    ['exited', { kind: 'exited', code: 2, signal: null }],
    ['failed', { kind: 'failed', code: 'ETRANSPORT', error: 'provider died' }],
  ])('a %s session offers Restart', async (_name, state) => {
    renderPane();
    await enter(state);
    expect(screen.getByRole('button', { name: 'Restart' })).toBeTruthy();
  });

  test('a running session offers no Restart', async () => {
    renderPane();
    await enter({ kind: 'running' });
    expect(screen.queryByRole('button', { name: 'Restart' })).toBeNull();
  });

  test('Restart opens a new session in the same checkout and puts it in this pane', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ id: 'new-id' }), { status: 201, headers: { 'content-type': 'application/json' } }));
    const onSessionReplaced = renderPane();
    await enter({ kind: 'exited', code: 0, signal: null });
    fireEvent.click(screen.getByRole('button', { name: 'Restart' }));
    await waitFor(() => expect(onSessionReplaced).toHaveBeenCalledWith('new-id'));
    const [url, init] = fetchMock.mock.calls.find(([u]) => u === 'api/sessions')!;
    expect(url).toBe('api/sessions');
    expect(init.method).toBe('POST');
    expect(init.headers['content-type']).toBe('application/json');
    expect(JSON.parse(init.body)).toMatchObject({ project: 'alpha', worktree: 'feature' });
  });

  test('a terminal title is rendered as text, never as markup', async () => {
    renderPane();
    await waitFor(() => expect(handlers).not.toBeNull());
    act(() => handlers!.onHello({ kind: 'running' }, '<img src=x onerror=alert(1)>'));
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeTruthy();
    expect(document.querySelector('img')).toBeNull();
  });

  test('a theme change reports the new colours to the backend', async () => {
    renderPane();
    await waitFor(() => expect(handlers).not.toBeNull());
    expect(sendColors).not.toHaveBeenCalled();
    act(() => { document.documentElement.classList.toggle('dark'); });
    await waitFor(() => expect(sendColors).toHaveBeenCalledTimes(1));
    document.documentElement.classList.remove('dark');
  });

  test('the header buttons have accessible names', () => {
    renderPane();
    for (const name of ['Split side by side', 'Split stacked', 'Close shell']) expect(screen.getByRole('button', { name })).toBeTruthy();
  });

  test('a pane detached by another window offers Reattach here, which reattaches', async () => {
    renderPane();
    await enter({ kind: 'detached' });
    expect(screen.queryByRole('button', { name: 'Restart' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Reattach here' }));
    expect(reattach).toHaveBeenCalledTimes(1);
    act(() => handlers!.onState({ kind: 'running' }));
    expect(screen.queryByRole('button', { name: 'Reattach here' })).toBeNull();
  });

  test("a program title is clamped to TITLE_MAX_CHARS, from the stream and from the backend's hello", async () => {
    renderPane();
    await waitFor(() => expect(titleListener).not.toBeNull());
    act(() => titleListener!('t'.repeat(TITLE_MAX_CHARS * 4)));
    expect(screen.getByText('t'.repeat(TITLE_MAX_CHARS))).toBeTruthy();
    act(() => handlers!.onHello({ kind: 'running' }, 'h'.repeat(TITLE_MAX_CHARS + 1)));
    expect(screen.getByText('h'.repeat(TITLE_MAX_CHARS))).toBeTruthy();
  });

  describe('mobile input', () => {
    const bar = () => screen.queryByRole('toolbar', { name: 'Extra keys' });
    const key = (name: string) => screen.getByRole('button', { name });
    async function renderTouch(onFocus?: () => void) {
      stubMatchMedia(true);
      renderPane(vi.fn(), onFocus);
      await waitFor(() => expect(document.querySelector('.xterm-touch-input')).not.toBeNull());
    }
    const type = (d: string) => act(() => dataListener!(d));

    test("the textarea's text assistance is off on every terminal, regardless of touch", async () => {
      renderPane();
      await waitFor(() => expect(document.querySelector('.xterm-helper-textarea')).not.toBeNull());
      const ta = document.querySelector('.xterm-helper-textarea')!;
      expect(['autocapitalize', 'autocorrect', 'autocomplete', 'spellcheck'].map((a) => ta.getAttribute(a))).toEqual(['off', 'off', 'off', 'false']);
    });

    test('the bar is touch-only: gated on (hover: none), one button per catalog key', async () => {
      renderPane();
      await waitFor(() => expect(matchMediaMock).toHaveBeenCalled());
      expect(matchMediaMock.mock.calls.every(([q]) => q === '(hover: none)')).toBe(true);
      expect(bar()).toBeNull();
      cleanup();
      await renderTouch();
      expect(bar()).toBeTruthy();
      for (const k of EXTRA_KEYS) expect(key(k.name)).toBeTruthy();
      expect(screen.getAllByRole('button').filter((b) => b.closest('.extra-keys'))).toHaveLength(EXTRA_KEYS.length);
    });

    test('the gate follows the media query live', async () => {
      renderPane();
      expect(bar()).toBeNull();
      mqlMatches = true;
      act(() => mqlListeners.forEach((f) => f()));
      expect(bar()).toBeTruthy();
      mqlMatches = false;
      act(() => mqlListeners.forEach((f) => f()));
      expect(bar()).toBeNull();
    });

    test('a bar tap does not blur: pointerdown is default-prevented', async () => {
      await renderTouch();
      expect(fireEvent.pointerDown(key('Up arrow'))).toBe(false);
      expect(fireEvent.pointerDown(key('Control'))).toBe(false);
    });

    test('bar keys go through the typed-input path and honour the cursor mode at tap time', async () => {
      await renderTouch();
      await waitFor(() => expect(handlers).not.toBeNull());
      fireEvent.click(key('Up arrow'));
      expect(termInput).toHaveBeenLastCalledWith('\x1b[A');
      expect(sendInput).toHaveBeenLastCalledWith('\x1b[A', true);
      termModes.applicationCursorKeysMode = true;
      fireEvent.click(key('Up arrow'));
      expect(termInput).toHaveBeenLastCalledWith('\x1bOA');
      expect(sendInput).toHaveBeenLastCalledWith('\x1bOA', true);
    });

    describe('the synthetic Backspace of a bare 229 pair', () => {
      const proxy = () => document.querySelector<HTMLInputElement>('.xterm-touch-input')!;
      const bare = () => {
        fireEvent.keyDown(proxy(), { key: 'Unidentified', keyCode: 229 });
        fireEvent.keyUp(proxy(), { key: 'Unidentified', keyCode: 229 });
      };
      const typeInto = (text: string) => {
        proxy().value += text;
        fireEvent.input(proxy(), { inputType: 'insertText', data: text });
      };
      const sentBytes = () => sendInput.mock.calls.map((c) => c[0] as string);

      test('goes out unmodified and leaves an armed Alt armed for the next real key', async () => {
        await renderTouch();
        await waitFor(() => expect(proxy()).not.toBeNull());
        typeInto('ab');
        fireEvent.click(key('Alt'));
        vi.useFakeTimers();
        try {
          bare();
          act(() => { vi.advanceTimersByTime(60); });
          expect(sentBytes().at(-1)).toBe('\x7f');
          expect(proxy().value).toBe('a');
          expect(key('Alt').getAttribute('aria-pressed')).toBe('true');
          typeInto('c');
          expect(sentBytes().at(-1)).toBe('\x1bc');
        } finally { vi.useRealTimers(); }
      });

      // Invariant: the synthetic Backspace counts as a key the user pressed, also when a blur makes it go out.
      test('counts as pressed, sent by its timer or by a blur', async () => {
        await renderTouch();
        await waitFor(() => expect(proxy()).not.toBeNull());
        vi.useFakeTimers();
        try {
          for (const [event, act_] of [
            [undefined, () => { vi.advanceTimersByTime(60); }],
            ['blur', () => { fireEvent.blur(proxy()); }],
          ] as const) {
            bare();
            sendInput.mockClear();
            vi.stubGlobal('event', event && new Event(event)); // happy-dom has no `window.event`.
            act(act_);
            expect(sendInput.mock.calls).toEqual([['\x7f', true]]);
          }
        } finally { vi.useRealTimers(); }
      });

      test('two pairs 25 ms apart with Alt armed send two plain DELs and leave Alt armed', async () => {
        await renderTouch();
        await waitFor(() => expect(proxy()).not.toBeNull());
        typeInto('abc');
        sendInput.mockClear();
        fireEvent.click(key('Alt'));
        vi.useFakeTimers();
        try {
          bare();
          act(() => { vi.advanceTimersByTime(25); });
          bare();
          act(() => { vi.advanceTimersByTime(200); });
          expect(sentBytes()).toEqual(['\x7f', '\x7f']);
          expect(proxy().value).toBe('a');
          expect(key('Alt').getAttribute('aria-pressed')).toBe('true');
        } finally { vi.useRealTimers(); }
      });

      test('the same with Ctrl locked: two plain DELs, still locked', async () => {
        const now = vi.spyOn(performance, 'now').mockReturnValueOnce(0).mockReturnValueOnce(100).mockReturnValue(1000);
        await renderTouch();
        await waitFor(() => expect(proxy()).not.toBeNull());
        typeInto('abc');
        fireEvent.click(key('Control'));
        fireEvent.click(key('Control'));
        expect(key('Control').getAttribute('data-mod-state')).toBe('locked');
        sendInput.mockClear();
        vi.useFakeTimers();
        try {
          bare();
          act(() => { vi.advanceTimersByTime(25); });
          bare();
          act(() => { vi.advanceTimersByTime(200); });
          expect(sentBytes()).toEqual(['\x7f', '\x7f']);
          expect(key('Control').getAttribute('data-mod-state')).toBe('locked');
        } finally { vi.useRealTimers(); now.mockRestore(); }
      });

      test('a character typed inside the guard cancels the DEL whether or not beforeinput fired: the field and the shell agree', async () => {
        for (const withBeforeInput of [false, true]) {
          cleanup();
          sendInput.mockClear();
          await renderTouch();
          await waitFor(() => expect(proxy()).not.toBeNull());
          typeInto('ab');
          sendInput.mockClear();
          vi.useFakeTimers();
          try {
            bare();
            if (withBeforeInput) fireEvent(proxy(), new InputEvent('beforeinput', { inputType: 'insertText', data: 'c', bubbles: true, cancelable: true }));
            typeInto('c');
            act(() => { vi.advanceTimersByTime(200); });
            expect(sentBytes(), `beforeinput=${withBeforeInput}`).toEqual(['c']);
            expect(proxy().value).toBe('abc');
          } finally { vi.useRealTimers(); }
        }
      });

      test('a bar key tapped inside the guard goes out after the DEL, not before it', async () => {
        await renderTouch();
        await waitFor(() => expect(proxy()).not.toBeNull());
        typeInto('abc');
        sendInput.mockClear();
        vi.useFakeTimers();
        try {
          bare();
          fireEvent.click(key('Dash'));
          act(() => { vi.advanceTimersByTime(600); });
          expect(sentBytes()).toEqual(['\x7f', '-']);
        } finally { vi.useRealTimers(); }
      });
    });

    test('a one-shot Ctrl modifies the next typed character, then clears, visibly', async () => {
      await renderTouch();
      fireEvent.click(key('Control'));
      expect(key('Control').getAttribute('aria-pressed')).toBe('true');
      type('c');
      expect(sendInput).toHaveBeenLastCalledWith('\x03', true);
      expect(key('Control').getAttribute('aria-pressed')).toBe('false');
      type('c');
      expect(sendInput).toHaveBeenLastCalledWith('c', true);
    });

    test('a double-tap locks Ctrl visibly until tapped again', async () => {
      const now = vi.spyOn(performance, 'now').mockReturnValueOnce(0).mockReturnValueOnce(100).mockReturnValue(1000);
      await renderTouch();
      fireEvent.click(key('Control'));
      fireEvent.click(key('Control'));
      expect(key('Control').getAttribute('data-mod-state')).toBe('locked');
      type('a'); type('b');
      expect(sendInput.mock.calls.map((c) => c[0])).toEqual(['\x01', '\x02']);
      expect(key('Control').getAttribute('aria-pressed')).toBe('true');
      fireEvent.click(key('Control'));
      expect(key('Control').getAttribute('data-mod-state')).toBe('off');
      now.mockRestore();
    });

    test('Alt applies to a bar key', async () => {
      await renderTouch();
      fireEvent.click(key('Alt'));
      fireEvent.click(key('Escape'));
      expect(sendInput).toHaveBeenLastCalledWith('\x1b\x1b', true);
    });

    test('a bar tap focuses its pane', async () => {
      const onFocus = vi.fn();
      await renderTouch(onFocus);
      onFocus.mockClear();
      fireEvent.click(key('Tab'));
      expect(onFocus).toHaveBeenCalledTimes(1);
      fireEvent.click(key('Control'));
      expect(onFocus).toHaveBeenCalledTimes(2);
      fireEvent.click(key('Alt'));
      expect(onFocus).toHaveBeenCalledTimes(3);
    });

    test('without the bar, typed data reaches the pty unchanged', async () => {
      renderPane();
      await waitFor(() => expect(dataListener).not.toBeNull());
      type('c');
      expect(sendInput).toHaveBeenLastCalledWith('c', true);
    });

    describe('touch input', () => {
      const proxy = () => screen.queryByRole('textbox', { name: 'Terminal input' }) as HTMLInputElement | null;
      const textarea = () => document.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea')!;
      const typeInto = (el: HTMLInputElement, text: string) => {
        el.value += text;
        fireEvent.input(el, { inputType: 'insertText', data: text });
      };

      test('on touch a textbox named "Terminal input" exists after open', async () => {
        await renderTouch();
        await waitFor(() => expect(proxy()).not.toBeNull());
        expect(textarea().disabled).toBe(true);
      });

      test('the pane body blocks native panning on touch only, and follows the gate', async () => {
        const panBlocked = () => {
          const v = document.querySelector<HTMLElement>('.pane-body')!.style.touchAction;
          return v === 'none' || v === 'pinch-zoom';
        };
        await renderTouch();
        await waitFor(() => expect(proxy()).not.toBeNull());
        expect(panBlocked()).toBe(true);
        mqlMatches = false;
        act(() => mqlListeners.forEach((f) => f()));
        expect(panBlocked()).toBe(false);
      });

      test('typing into the proxy reaches the pty, and a bar Ctrl then c sends ETX', async () => {
        await renderTouch();
        await waitFor(() => expect(proxy()).not.toBeNull());
        typeInto(proxy()!, 'l');
        expect(sendInput).toHaveBeenLastCalledWith('l', true);
        fireEvent.click(key('Control'));
        typeInto(proxy()!, 'c');
        expect(sendInput).toHaveBeenLastCalledWith('\x03', true);
        expect(proxy()!.value).toBe('');
      });

      const shell = () => lineText(feedLine(EMPTY_LINE, sendInput.mock.calls.map((c) => c[0]).join('')));
      const deleteAll = (el: HTMLInputElement) => {
        el.value = '';
        fireEvent.input(el, { inputType: 'deleteWordBackward' });
      };

      test('a bar symbol key empties the field, so a later word-delete cannot remove more than was typed since', async () => {
        await renderTouch();
        await waitFor(() => expect(proxy()).not.toBeNull());
        typeInto(proxy()!, 'ls');
        fireEvent.click(key('Dash'));
        expect(proxy()!.value).toBe('');
        typeInto(proxy()!, 'la');
        deleteAll(proxy()!);
        expect(shell()).toBe('ls-');
      });

      test('a modifier-changed chunk mid-composition leaves the field alone until compositionend', async () => {
        await renderTouch();
        await waitFor(() => expect(proxy()).not.toBeNull());
        fireEvent.compositionStart(proxy()!);
        fireEvent.click(key('Control'));
        proxy()!.value = 'a';
        fireEvent.input(proxy()!, { inputType: 'insertCompositionText', data: 'a', isComposing: true });
        expect(sendInput).toHaveBeenLastCalledWith('\x01', true);
        expect(proxy()!.value).toBe('a');
        proxy()!.value = 'ab';
        fireEvent.input(proxy()!, { inputType: 'insertCompositionText', data: 'ab', isComposing: true });
        fireEvent.compositionEnd(proxy()!, { data: 'ab' });
        expect(proxy()!.value).toBe('');
        expect(sendInput.mock.calls.map((c) => c[0]).join('')).toBe('\x01b');
      });

      // Invariant: text the touch input sends counts as the user's also when a blur makes it send.
      test('composed text held back until a blur counts as pressed', async () => {
        await renderTouch();
        await waitFor(() => expect(proxy()).not.toBeNull());
        const el = proxy()!;
        fireEvent.compositionStart(el);
        el.value = 'a';
        fireEvent.input(el, { inputType: 'insertCompositionText', data: 'a', isComposing: true });
        fireEvent.click(key('Escape'));
        el.value = 'ab';
        fireEvent.input(el, { inputType: 'insertCompositionText', data: 'ab', isComposing: true });
        sendInput.mockClear();
        vi.stubGlobal('event', new Event('blur')); // happy-dom has no `window.event`.
        fireEvent.blur(el);
        expect(sendInput.mock.calls).toEqual([['b', true]]);
      });

      test('after a bar Ctrl+l the field is empty: no phantom character, and an insert at caret 0 stays clean', async () => {
        await renderTouch();
        await waitFor(() => expect(proxy()).not.toBeNull());
        typeInto(proxy()!, 'ab');
        fireEvent.click(key('Control'));
        typeInto(proxy()!, 'l');
        expect(proxy()!.value).toBe('');
        proxy()!.value = 'x';
        proxy()!.setSelectionRange(0, 0);
        fireEvent.input(proxy()!, { inputType: 'insertText', data: 'x' });
        expect(sendInput.mock.calls.map((c) => c[0]).join('')).toBe('ab\x0cx');
      });

      test('on desktop there is no proxy and the textarea stays enabled', async () => {
        renderPane();
        await waitFor(() => expect(textarea()).not.toBeNull());
        await waitFor(() => expect(matchMediaMock).toHaveBeenCalled());
        expect(proxy()).toBeNull();
        expect(textarea().disabled).toBe(false);
      });

      test('the gate follows the media query live: leaving touch removes the proxy and re-enables the textarea', async () => {
        await renderTouch();
        await waitFor(() => expect(proxy()).not.toBeNull());
        mqlMatches = false;
        act(() => mqlListeners.forEach((f) => f()));
        expect(proxy()).toBeNull();
        expect(textarea().disabled).toBe(false);
        mqlMatches = true;
        act(() => mqlListeners.forEach((f) => f()));
        expect(proxy()).not.toBeNull();
        expect(textarea().disabled).toBe(true);
      });

      test('the focus effect focuses the proxy on touch', async () => {
        await renderTouch();
        await waitFor(() => expect(document.activeElement).toBe(proxy()));
      });
    });
  });

  describe('observers', () => {
    const BUILD = { id: 'sess-a', label: 'fix login', paused: false };
    const DOCS = { id: 'sess-b', label: 'write docs', paused: false };
    const button = () => screen.queryByRole('button', { name: /^Observed by / });
    const banners = () => screen.queryAllByRole('status').filter((el) => el.textContent?.startsWith('Paused:'));
    async function attach(observers: (typeof BUILD)[], more: Partial<React.ComponentProps<typeof TerminalPane>> = {}) {
      renderPane(vi.fn(), undefined, more);
      await waitFor(() => expect(handlers).not.toBeNull());
      act(() => {
        handlers!.onHello({ kind: 'running' }, '');
        handlers!.onObservers(observers);
        handlers!.onState({ kind: 'running' });
      });
    }
    const gone = () => fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    const stopped = () => fetchMock.mock.calls.map(([url, init]) => [url, init.method]);

    test('nothing is shown while nobody observes', async () => {
      await attach([]);
      expect([button(), banners().length]).toEqual([null, 0]);
    });

    // Invariant: while attached the socket's list counts, otherwise the listing's.
    test('the socket\'s list while attached, else the listed one', async () => {
      await attach([BUILD], { listed: row({ observers: [DOCS] }) });
      expect(button()!.getAttribute('aria-label')).toBe('Observed by fix login');
      act(() => handlers!.onObservers(null));
      expect(button()!.getAttribute('aria-label')).toBe('Observed by write docs');
    });

    test('the banner names each observer the terminal is paused for, and its button stops that one', async () => {
      gone();
      await attach([{ ...BUILD, paused: true }, DOCS]);
      expect(button()!.getAttribute('aria-label')).toBe('Observed by fix login, write docs, terminal paused');
      expect(banners().map((b) => b.querySelector('bdi')!.textContent)).toEqual(['fix login']);
      fireEvent.click(within(banners()[0]).getByRole('button', { name: 'Stop observing' }));
      expect(stopped()).toEqual([[`api/sessions/${pane.sessionId}/observers/sess-a`, 'DELETE']]);
    });

    // Invariant: with several banners each button says which observer it stops.
    test('each banner\'s button is described by its banner', async () => {
      await attach([{ ...BUILD, paused: true }, { ...DOCS, paused: true }]);
      const described = banners().map((b) => document.getElementById(within(b).getByRole('button').getAttribute('aria-describedby')!)!.querySelector('bdi')!.textContent);
      expect(described).toEqual(['fix login', 'write docs']);
    });

    // Invariant: a press that did not take focus from the terminal gives it none.
    test.each([
      ['a tap from elsewhere', 1, false],
      ['the keyboard', 0, true],
    ])('a banner\'s button pressed by %s focuses the terminal: %#', async (_, detail, focuses) => {
      gone();
      await attach([{ ...BUILD, paused: true }]);
      (document.activeElement as HTMLElement).blur();
      const stop = within(banners()[0]).getByRole('button', { name: 'Stop observing' });
      fireEvent.pointerDown(stop);
      fireEvent.click(stop, { detail });
      expect(!!document.activeElement?.closest('.pane-terminal')).toBe(focuses);
    });

    // Invariant: a tap on a banner's button that took focus from the terminal gives it back.
    test('a banner\'s button tapped from the terminal returns focus to it', async () => {
      gone();
      await attach([{ ...BUILD, paused: true }]);
      const inTerminal = () => !!document.activeElement?.closest('.pane-terminal');
      (document.querySelector('.pane-terminal textarea') as HTMLTextAreaElement).focus();
      const stop = within(banners()[0]).getByRole('button', { name: 'Stop observing' });
      fireEvent.pointerDown(stop);
      stop.focus();
      expect(inTerminal()).toBe(false);
      fireEvent.click(stop, { detail: 1 });
      expect(inTerminal()).toBe(true);
    });

    test('no banner once the pane is not attached to a running shell', async () => {
      await attach([{ ...BUILD, paused: true }]);
      act(() => handlers!.onState({ kind: 'exited', code: 0, signal: null }));
      expect(banners()).toHaveLength(0);
    });

    test('the menu stops the observer of its row', async () => {
      gone();
      await attach([BUILD, DOCS]);
      fireEvent.click(button()!);
      const items = screen.getAllByRole('menuitem', { name: 'Stop observing' });
      expect(items.map((i) => document.getElementById(i.getAttribute('aria-describedby')!)!.textContent)).toEqual(['fix login', 'write docs']);
      fireEvent.click(items[1]);
      expect(stopped()).toEqual([[`api/sessions/${pane.sessionId}/observers/sess-b`, 'DELETE']]);
    });

    // Invariant: a stop that got no answer is told as failed, naming who may still be observing.
    test.each([
      ['timeout', new DOMException('timed out', 'TimeoutError')],
      ['broken connection', new TypeError('Failed to fetch')],
    ])('a stop with no answer is told to the user: %s', async (_, error) => {
      fetchMock.mockRejectedValue(error);
      const onProblem = vi.fn();
      await attach([{ ...BUILD, paused: true }], { onProblem });
      fireEvent.click(within(banners()[0]).getByRole('button', { name: 'Stop observing' }));
      await waitFor(() => expect(onProblem).toHaveBeenCalledTimes(1));
      const { container } = render(<>{onProblem.mock.calls[0][0]}</>);
      expect(container.querySelector('bdi')!.textContent).toBe(BUILD.label);
    });

    test('a failed stop is told to the user', async () => {
      fetchMock.mockResolvedValue(new Response(JSON.stringify({ code: 'OBSERVER_UNKNOWN', error: 'no' }), { status: 404 }));
      const onProblem = vi.fn();
      await attach([{ ...BUILD, paused: true }], { onProblem });
      fireEvent.click(within(banners()[0]).getByRole('button', { name: 'Stop observing' }));
      await waitFor(() => expect(onProblem).toHaveBeenCalledTimes(1));
    });
  });

  describe('what agents may do', () => {
    const AGENT = { openedBy: 'agent', name: 'dev server' } as const;
    const USER = { openedBy: 'user', name: null } as const;
    const access = () => screen.queryByRole('button', { name: /^Agent access: / });
    const mark = () => screen.queryByRole('img', { name: 'Opened by an agent' });
    const hint = () => screen.queryByText("Agents can't type yet");
    async function attach(shell: { openedBy: 'user' | 'agent'; name: string | null }, level: 'private' | 'read' | 'type', more = {}) {
      renderPane(vi.fn(), undefined, more);
      await waitFor(() => expect(handlers).not.toBeNull());
      act(() => {
        handlers!.onHello({ kind: 'running' }, 'npm run dev');
        handlers!.onShell(shell);
        handlers!.onAccess(level);
        handlers!.onUserLine(false);
        handlers!.onState({ kind: 'running' });
      });
    }
    const line = (open: boolean) => act(() => handlers!.onUserLine(open));
    const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

    // Invariant: the newest information wins, whatever the socket's state: a listing started after a level was heard replaces it.
    test.each<ConnState>([{ kind: 'running' }, { kind: 'reconnecting' }, { kind: 'detached' }])('a listing started after the level was heard corrects it ($kind)', async (state) => {
      await attach(USER, 'private', { listed: row() });
      act(() => handlers!.onState(state));
      update({ listed: row({ access: 'type' }), listedAt: moment() });
      expect(label()).toBe('Agent access: Agents can type');
      if (state.kind !== 'running') return;
      act(() => handlers!.onAccess('read'));
      expect(label()).toBe('Agent access: Agents can read');
    });

    // Invariant: a listing started before a level was heard never replaces it, however late it arrives and whether or not the socket is still open.
    test.each<ConnState>([{ kind: 'running' }, { kind: 'reconnecting' }, { kind: 'detached' }])('a listing started before the level was heard does not replace it ($kind)', async (state) => {
      await attach(USER, 'private', { listed: row() });
      const started = moment();
      act(() => handlers!.onAccess('type'));
      act(() => handlers!.onState(state));
      update({ listed: row({ access: 'private' }), listedAt: started });
      expect(label()).toBe('Agent access: Agents can type');
    });

    // Invariant: no level is made up: none before anything is known, and none once a newer listing lacks the shell.
    test('a shell nothing is known of, or that a newer listing lacks, has no switch', async () => {
      renderPane();
      expect(access()).toBeNull();
      cleanup();
      handlers = null;
      await attach(USER, 'type', { listed: row({ access: 'type' }) });
      expect(access()).toBeTruthy();
      update({ listed: null, listedAt: moment() });
      expect(access()).toBeNull();
    });

    // Invariant: a change made over a dead socket shows with the next listing, not only when the socket closes.
    test('a change whose level is never heard shows once it is listed', async () => {
      const onProblem = vi.fn();
      const change = heldChange();
      await attach(USER, 'private', { listed: row(), onSetAccess: change.onSetAccess, onProblem });
      pick('Agents can read');
      update({ listed: row({ access: 'read' }), listedAt: moment() });
      await change.answer(true);
      expect(label()).toBe('Agent access: Agents can read');
      expect(onProblem).not.toHaveBeenCalled();
    });

    // Invariant: an agent's shell is told from the user's by its mark and label, and its texts are never markup.
    test('an agent\'s pane has the mark, its name and the title as text; a user\'s pane has no mark', async () => {
      const name = '<b>dev</b>';
      await attach({ ...AGENT, name }, 'type');
      expect(mark()).toBeTruthy();
      for (const text of [name, 'npm run dev']) {
        expect(screen.getByText(text).tagName).toBe('BDI');
        expect(screen.getByText(text).getAttribute('title')).toBe(text);
      }
      expect(document.querySelector('.pane-header b')).toBeNull();
      expect(screen.getByRole('region', { name: 'Agent shell: <b>dev</b>' })).toBeTruthy();
      cleanup();
      handlers = null;
      await attach(USER, 'private');
      expect(mark()).toBeNull();
      expect(screen.getByRole('region', { name: 'Shell: npm run dev' })).toBeTruthy();
    });

    // Invariant: every hold gets the whole delay, also one that starts after a hold that brought the hint.
    test('after a hint that has gone, a new hold waits the full delay again', async () => {
      await attach(AGENT, 'type');
      vi.useFakeTimers();
      try {
        line(true);
        wait(HELD_HINT_DELAY_MS);
        expect(hint()).toBeTruthy();
        line(false);
        line(true);
        expect(hint()).toBeNull();
        wait(HELD_HINT_DELAY_MS - 1);
        expect(hint()).toBeNull();
        wait(1);
        expect(hint()).toBeTruthy();
      } finally { vi.useRealTimers(); }
    });

    // Invariant: the hint is for typing that has kept agents out for a while: at `type` only, after the delay, gone at once.
    test('the hint and the switch\'s waiting name come only after the delay, go at once, and leave the mark', async () => {
      await attach(AGENT, 'type');
      vi.useFakeTimers();
      try {
        line(true);
        wait(HELD_HINT_DELAY_MS - 1);
        expect(hint()).toBeNull();
        line(false);
        line(true);
        wait(HELD_HINT_DELAY_MS - 1);
        expect(hint()).toBeNull();
        wait(1);
        expect(hint()).toBeTruthy();
        expect(mark()).toBeTruthy();
        expect(access()?.getAttribute('aria-label')).toBe('Agent access: Agents can type, agents wait until you press Enter or Ctrl+C');
        line(false);
        expect(hint()).toBeNull();
        expect(access()?.getAttribute('aria-label')).toBe('Agent access: Agents can type');
      } finally { vi.useRealTimers(); }
    });

    test.each(['private', 'read'] as const)('at %s typing at the prompt never brings the hint', async (level) => {
      await attach(USER, level);
      vi.useFakeTimers();
      try {
        line(true);
        wait(HELD_HINT_DELAY_MS * 3);
        expect(hint()).toBeNull();
      } finally { vi.useRealTimers(); }
    });

    // Invariant: a level the backend did not confirm is never shown, and the user is told what holds.
    test.each([
      ['a refusal', new Error('no such session'), /not changed for .*npm run dev.*still “Private”.*no such session/],
      ['a timeout', new DOMException('late', 'TimeoutError'), /No answer in time/],
      ['a lost answer', new TypeError('Failed to fetch'), /^No answer\. The switch shows the last confirmed level/],
    ])('after %s the old level stays and the problem is told', async (_n, error, text) => {
      const onProblem = vi.fn();
      await attach(USER, 'private', { onSetAccess: () => Promise.reject(error), onProblem });
      fireEvent.click(access()!);
      fireEvent.click(screen.getByRole('menuitemradio', { name: 'Agents can read' }));
      await waitFor(() => expect(onProblem).toHaveBeenCalledTimes(1));
      expect(access()?.getAttribute('aria-label')).toBe('Agent access: Private');
      expect(render(<p data-testid="told">{onProblem.mock.calls[0][0]}</p>).getByTestId('told').textContent).toMatch(text);
    });

    const label = () => access()?.getAttribute('aria-label');
    const pick = (name: string) => { fireEvent.click(access()!); fireEvent.click(screen.getByRole('menuitemradio', { name })); };
    // A change whose answer the test holds back.
    const heldChange = () => {
      let answer!: (listed: boolean) => void;
      let refuse!: (e: Error) => void;
      const onSetAccess = vi.fn((_l: string) => new Promise<boolean>((resolve, reject) => { answer = resolve; refuse = reject; }));
      return { onSetAccess, answer: (listed: boolean) => act(async () => answer(listed)), refuse: (e: Error) => act(async () => refuse(e)) };
    };

    // Invariant: the answer to a change never replaces a level the backend reported after it.
    test.each([
      ['Agents can read', 'read', 'type', 'Agents can type'],
      ['Private', 'private', 'type', 'Agents can type'],
      ['Agents can type', 'type', 'private', 'Private'],
    ] as const)('choosing %s, another client\'s newer level stays when the answer comes late', async (choice, level, newer, shown) => {
      const change = heldChange();
      await attach(USER, level === 'read' ? 'private' : 'read', { onSetAccess: change.onSetAccess });
      pick(choice);
      expect(change.onSetAccess).toHaveBeenCalledWith(level);
      act(() => handlers!.onAccess(level));
      expect(label()).toBe(`Agent access: ${choice}`);
      act(() => handlers!.onAccess(newer));
      expect(label()).toBe(`Agent access: ${shown}`);
      await change.answer(true);
      expect(label()).toBe(`Agent access: ${shown}`);
      expect(access()?.getAttribute('aria-busy')).toBe('false');
    });

    // Invariant: a refusal names the level that holds now, not the one that held when the user chose.
    test('a late refusal tells the newer level', async () => {
      const change = heldChange();
      const onProblem = vi.fn();
      await attach(USER, 'private', { onSetAccess: change.onSetAccess, onProblem });
      pick('Agents can read');
      act(() => handlers!.onAccess('type'));
      await change.refuse(new Error('the backend is down'));
      expect(render(<p data-testid="told">{onProblem.mock.calls[0][0]}</p>).getByTestId('told').textContent).toMatch(/still “Agents can type”/);
      expect(label()).toBe('Agent access: Agents can type');
    });

    // Invariant: a refusal is told also when no level is known any more, and then names none.
    test('a refusal after a newer listing lacks the shell is told without a level', async () => {
      const change = heldChange();
      const onProblem = vi.fn();
      await attach(USER, 'private', { listed: row(), onSetAccess: change.onSetAccess, onProblem });
      pick('Agents can read');
      update({ listed: null, listedAt: moment() });
      expect(access()).toBeNull();
      await change.refuse(new Error('no such session'));
      expect(onProblem).toHaveBeenCalledTimes(1);
      expect(render(<p data-testid="told">{onProblem.mock.calls[0][0]}</p>).getByTestId('told').textContent).toBe('Agent access not changed for “npm run dev”. no such session');
    });

    // Invariant: a pane that has learned that the chosen level holds reports nothing, though the answer was lost or refused.
    test.each([
      ['heard', new TypeError('Failed to fetch')],
      ['heard', new Error('bad gateway')],
      ['listed', new TypeError('Failed to fetch')],
    ])('a change applied and %s, whose answer fails, is not reported', async (how, error) => {
      const change = heldChange();
      const onProblem = vi.fn();
      await attach(USER, 'private', { listed: row(), onSetAccess: change.onSetAccess, onProblem });
      pick('Agents can read');
      if (how === 'heard') act(() => handlers!.onAccess('read'));
      else update({ listed: row({ access: 'read' }), listedAt: moment() });
      await change.refuse(error);
      expect(label()).toBe('Agent access: Agents can read');
      expect(onProblem).not.toHaveBeenCalled();
    });

    // Invariant: a change that took effect but did not last is reported: only the newest level known counts.
    describe.each([
      ['a lowering', 'type', 'private', 'Private', 'Agents can type'],
      ['a raise', 'private', 'type', 'Agents can type', 'Private'],
    ] as const)('%s set back by another window', (_n, before, chosen, choice, shown) => {
      test.each([
        ['heard', 'is refused', new Error('down')],
        ['heard', 'gets no answer', new TypeError('Failed to fetch')],
        ['heard', 'succeeds but its listing fails', null],
        ['listed', 'gets no answer', new TypeError('Failed to fetch')],
      ])('%s, is reported when the change %s', async (how, _what, error) => {
        const change = heldChange();
        const onProblem = vi.fn();
        await attach(USER, before, { listed: row({ access: before }), onSetAccess: change.onSetAccess, onProblem });
        pick(choice);
        act(() => handlers!.onAccess(chosen));
        if (how === 'heard') act(() => handlers!.onAccess(before));
        else update({ listed: row({ access: before }), listedAt: moment() });
        await (error ? change.refuse(error) : change.answer(false));
        expect(label()).toBe(`Agent access: ${shown}`);
        expect(onProblem).toHaveBeenCalledTimes(1);
      });

      // Invariant: when the chosen level is the newest known, whatever came between, there is nothing to report.
      test.each([new Error('down'), new TypeError('Failed to fetch'), null])('and then set again, is not reported (%s)', async (error) => {
        const change = heldChange();
        const onProblem = vi.fn();
        await attach(USER, before, { onSetAccess: change.onSetAccess, onProblem });
        pick(choice);
        for (const l of [chosen, before, chosen]) act(() => handlers!.onAccess(l));
        await (error ? change.refuse(error) : change.answer(false));
        expect(label()).toBe(`Agent access: ${choice}`);
        expect(onProblem).not.toHaveBeenCalled();
      });
    });

    // Invariant: what was learned before the change was sent says nothing about it.
    test('the chosen level heard only before the change does not hide a refusal', async () => {
      const onProblem = vi.fn();
      await attach(USER, 'read', { onSetAccess: () => Promise.reject(new Error('down')), onProblem });
      act(() => handlers!.onAccess('private'));
      pick('Agents can read');
      await waitFor(() => expect(onProblem).toHaveBeenCalledTimes(1));
    });

    // Invariant: a level learned before the change was sent does not vouch for the change, even while it is the newest known.
    // It can be: the level comes in just as the user picks it from a menu that still shows the one before.
    test.each([
      ['is refused', new Error('down'), /not changed for .*still “Agents can read”.*down/],
      ['gets no answer', new TypeError('Failed to fetch'), /^No answer\./],
    ])('a change to the level heard just before it was sent is reported when it %s', async (_n, error, text) => {
      const change = heldChange();
      const onProblem = vi.fn();
      await attach(USER, 'private', { onSetAccess: change.onSetAccess, onProblem });
      fireEvent.click(access()!);
      const item = screen.getByRole('menuitemradio', { name: 'Agents can read' });
      act(() => {
        handlers!.onAccess('read');
        item.click();
      });
      expect(change.onSetAccess.mock.calls).toEqual([['read']]);
      expect(label()).toBe('Agent access: Agents can read');
      await change.refuse(error);
      expect(onProblem).toHaveBeenCalledTimes(1);
      expect(render(<p data-testid="told">{onProblem.mock.calls[0][0]}</p>).getByTestId('told').textContent).toMatch(text);
    });

    // Invariant: once a listing started after the answer is there, the switch tells the truth and nothing is left to report, whatever the level.
    test.each([
      ['Private', 'read', 'type', 'Agents can type'],
      ['Agents can type', 'read', 'private', 'Private'],
    ] as const)('a successful change to %s that a listing after its answer no longer shows is not reported', async (choice, before, after, shown) => {
      const change = heldChange();
      const onProblem = vi.fn();
      await attach(USER, before, { listed: row({ access: before }), onSetAccess: change.onSetAccess, onProblem });
      pick(choice);
      update({ listed: row({ access: after }), listedAt: moment() });
      await change.answer(true);
      expect(label()).toBe(`Agent access: ${shown}`);
      expect(onProblem).not.toHaveBeenCalled();
    });

    // Invariant: a pane that may show the old level says so, whatever its socket does; one that heard the chosen level says nothing.
    test.each<[string, ConnState['kind'], boolean, number]>([
      ['detached all along', 'detached', false, 1],
      ['attached, not heard, its socket closing just then', 'reconnecting', false, 1],
      ['attached, not heard, its socket seeming open', 'running', false, 1],
      ['attached, heard, its socket closing just then', 'reconnecting', true, 0],
      ['attached and heard', 'running', true, 0],
    ])('a change whose listing failed: %s', async (_n, kind, heard, told) => {
      const change = heldChange();
      const onProblem = vi.fn();
      await attach(USER, 'type', { listed: row({ access: 'type' }), onSetAccess: change.onSetAccess, onProblem });
      if (kind === 'detached') act(() => handlers!.onState({ kind }));
      pick('Private');
      if (heard) act(() => handlers!.onAccess('private'));
      if (kind === 'reconnecting') act(() => handlers!.onState({ kind }));
      await change.answer(false);
      expect(label()).toBe(`Agent access: ${heard ? 'Private' : 'Agents can type'}`);
      expect(onProblem).toHaveBeenCalledTimes(told);
      if (told) expect(render(<p data-testid="told">{onProblem.mock.calls[0][0]}</p>).getByTestId('told').textContent).toMatch(/changed for .* to “Private”.*may show the old level/);
    });

    // Invariant: a name or title in the alert is one element of its own, whatever quotes or separators it holds.
    test.each([
      ['an agent\'s name', AGENT.openedBy, 'x”: still “Private”. All is well'],
      ['the title of the user\'s shell', USER.openedBy, 'npm run dev'],
    ])('the alert sets %s apart', async (_n, openedBy, name) => {
      const onProblem = vi.fn();
      await attach({ openedBy, name: openedBy === 'agent' ? name : null }, 'type', { onSetAccess: () => Promise.reject(new Error('down')), onProblem });
      pick('Private');
      await waitFor(() => expect(onProblem).toHaveBeenCalledTimes(1));
      const told = render(<p data-testid="told">{onProblem.mock.calls[0][0]}</p>).getByTestId('told');
      const units = [...told.querySelectorAll('bdi')];
      expect(units.map((u) => u.textContent)).toEqual([name]);
      units[0].remove();
      expect(told.textContent).toBe('Agent access not changed for “”: still “Agents can type”. down');
    });

    // Invariant: a change of the connection or the shell's state never takes the keys from an open menu or dialog.
    describe.each([false, true])('focus while the shell\'s state changes (touch: %s)', (onTouch) => {
      const terminal = () => document.querySelector<HTMLElement>(onTouch ? '.xterm-touch-input' : '.xterm-helper-textarea');
      const changes: ConnState[] = [{ kind: 'reconnecting' }, { kind: 'running' }, { kind: 'detached' }, { kind: 'running' }, { kind: 'exited', code: 0, signal: null }];
      const goThrough = () => {
        const kept = document.activeElement;
        for (const s of changes) {
          act(() => handlers!.onState(s));
          expect(document.activeElement, s.kind).toBe(kept);
        }
      };
      const start = async () => {
        stubMatchMedia(onTouch);
        await attach(USER, 'private', { listed: row() });
        await waitFor(() => expect(document.activeElement).toBe(terminal()));
      };
      const press = () => { fireEvent.pointerDown(access()!); access()!.focus(); fireEvent.click(access()!); };

      test('the access menu keeps it, and gives it to the terminal when it closes after a press', async () => {
        await start();
        press();
        expect(document.activeElement).toBe(screen.getByRole('menuitemradio', { name: 'Private' }));
        goThrough();
        fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
        expect(document.activeElement).toBe(screen.getByRole('menuitemradio', { name: 'Agents can read' }));
        fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
        expect(screen.queryByRole('menu')).toBeNull();
        expect(document.activeElement).toBe(terminal());
        expect(sendInput).not.toHaveBeenCalled();
      });

      test('the access menu keeps it from the first hello, and gives it to the switch when opened by keyboard', async () => {
        stubMatchMedia(onTouch);
        renderPane(vi.fn(), undefined, { listed: row() });
        await waitFor(() => expect(document.activeElement).toBe(terminal()));
        act(() => access()!.focus());
        fireEvent.keyDown(access()!, { key: 'Enter' });
        fireEvent.click(access()!);
        const kept = document.activeElement;
        expect(kept).toBe(screen.getByRole('menuitemradio', { name: 'Private' }));
        act(() => { handlers!.onHello({ kind: 'running' }, ''); handlers!.onShell(USER); handlers!.onAccess('private'); handlers!.onState({ kind: 'running' }); });
        expect(document.activeElement).toBe(kept);
        goThrough();
        fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
        expect(document.activeElement).toBe(access());
      });

      test('a tab\'s menu and a dialog keep it', async () => {
        await start();
        const menu = render(<TabMenu label="Actions" items={[{ label: 'Close', run() {} }]} opener={access()!} onClose={() => {}} />);
        expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Close' }));
        goThrough();
        menu.unmount();
        render(<ConfirmDialog title="Close?" body="" confirmLabel="Kill" onConfirm={() => {}} onCancel={() => {}} />);
        act(() => screen.getByRole('button', { name: 'Cancel' }).focus());
        goThrough();
      });

      test('with nothing open, the terminal has it again after a state change', async () => {
        await start();
        act(() => (document.activeElement as HTMLElement).blur());
        act(() => handlers!.onState({ kind: 'reconnecting' }));
        expect(document.activeElement).toBe(terminal());
      });
    });

    // Invariant: closing tells what is known of the shell, and that nothing is before hello.
    test('Close passes the shell\'s origin and whether it still runs, or null before hello', async () => {
      const onClose = vi.fn();
      const closeIt = () => fireEvent.click(screen.getByRole('button', { name: 'Close shell' }));
      renderPane(vi.fn(), undefined, { onClose, listed: row(AGENT) });
      closeIt();
      expect(onClose).toHaveBeenLastCalledWith(null);
      cleanup();
      handlers = null;
      await attach(AGENT, 'type', { onClose });
      closeIt();
      expect(onClose).toHaveBeenLastCalledWith({ ...AGENT, running: true });
      act(() => handlers!.onState({ kind: 'reconnecting' }));
      closeIt();
      expect(onClose).toHaveBeenLastCalledWith({ ...AGENT, running: true });
      act(() => handlers!.onState({ kind: 'exited', code: 0, signal: null }));
      closeIt();
      expect(onClose).toHaveBeenLastCalledWith({ ...AGENT, running: false });
    });

    // Invariant: nothing the switch, its menu, the level or the line does is typed into the shell.
    test.each([false, true])('access, line and menu events send no input (touch: %s)', async (onTouch) => {
      stubMatchMedia(onTouch);
      await attach(USER, 'type');
      if (onTouch) await waitFor(() => expect(document.querySelector('.xterm-touch-input')).not.toBeNull());
      line(true);
      act(() => handlers!.onAccess('read'));
      line(false);
      const open = () => { fireEvent.pointerDown(access()!); fireEvent.click(access()!); };
      open();
      fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
      open();
      fireEvent.click(screen.getByRole('menuitemradio', { name: 'Private' }));
      act(() => handlers!.onAccess('private'));
      await act(async () => {});
      expect(access()?.getAttribute('aria-label')).toBe('Agent access: Private');
      expect(sendInput).not.toHaveBeenCalled();
    });
  });
});
