// Terminal limits the backend mirror and the browser pane must agree on.

// Scrollback lines kept by the backend mirror, and by the browser so a replay fits.
export const SCROLLBACK_LINES = 5000;
// The longest program title (OSC 0/2) kept or shown.
export const TITLE_MAX_CHARS = 256;

export const clampTitle = (title) => String(title).slice(0, TITLE_MAX_CHARS);

// What agents may do with a shell, least first (docs/agent-shells.md → Access).
export const ACCESS_LEVELS = ['private', 'read', 'type'];

// The terminal's colours when the host's theme tokens are unknown: the page's
// fallbacks, and the backend's answer while no page has reported its own.
export const FALLBACK_COLORS = {
  dark: { foreground: '#f2f1f0', background: '#1b1917', cursor: '#d9714f' },
  light: { foreground: '#1f1b18', background: '#fdfcfb', cursor: '#d9714f' },
};
