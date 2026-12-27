const PREFIX = 'code-terminal:';

// The only localStorage user; keys are prefixed so cc's own `code-conductor:*` keys are never touched.
export function getItem(key: string): string | null {
  try { return localStorage.getItem(PREFIX + key); } catch { return null; }
}
export function setItem(key: string, value: string): void {
  try { localStorage.setItem(PREFIX + key, value); } catch { /* storage unavailable: the value is only a convenience */ }
}

// The only sessionStorage user. These values last as long as the browser tab, and duplicating the tab copies them.
export function getTabItem(key: string): string | null {
  try { return sessionStorage.getItem(PREFIX + key); } catch { return null; }
}
export function setTabItem(key: string, value: string): void {
  try { sessionStorage.setItem(PREFIX + key, value); } catch { /* storage unavailable: a reconnect may need Reattach here */ }
}
