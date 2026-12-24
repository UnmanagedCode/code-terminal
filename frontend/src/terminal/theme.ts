// The terminal's colours from the host's tokens. xterm does not parse oklch, so
// each token is resolved to rgb by painting one canvas pixel. ANSI 0-15 keep
// xterm's defaults.
import type { ITheme } from '@xterm/xterm';
import { FALLBACK_COLORS, type TerminalColors } from '../../../shared/terminal.js';

export const TERMINAL_FONT = '"Geist Mono Variable", ui-monospace, SFMono-Regular, Menlo, monospace';

const hex = (n: number) => n.toString(16).padStart(2, '0');

function resolver() {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const style = getComputedStyle(document.documentElement);
  return (token: string, fallback: string): string => {
    const value = style.getPropertyValue(token).trim();
    if (!ctx || !value) return fallback;
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = fallback;
    ctx.fillStyle = value;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    return `#${hex(r)}${hex(g)}${hex(b)}${a === 255 ? '' : hex(a)}`;
  };
}

export function terminalTheme(): ITheme & TerminalColors {
  const color = resolver();
  const fallback = document.documentElement.classList.contains('dark') ? FALLBACK_COLORS.dark : FALLBACK_COLORS.light;
  const background = color('--background', fallback.background);
  return {
    background,
    foreground: color('--foreground', fallback.foreground),
    cursor: color('--primary', fallback.cursor),
    cursorAccent: background,
    selectionBackground: color('--ring', '#d9714f80'),
  };
}

// Calls `apply` whenever the page's theme flips (the bridge toggles <html>'s class).
export function onThemeChange(apply: () => void): () => void {
  const obs = new MutationObserver(apply);
  obs.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-cc-theme'] });
  return () => obs.disconnect();
}
