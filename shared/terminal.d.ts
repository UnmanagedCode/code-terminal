export const SCROLLBACK_LINES: number;
export const TITLE_MAX_CHARS: number;
export function clampTitle(title: string): string;
export type AccessLevel = 'private' | 'read' | 'type';
export const ACCESS_LEVELS: readonly AccessLevel[];
export type TerminalColors = { foreground: string; background: string; cursor: string };
export const FALLBACK_COLORS: { dark: TerminalColors; light: TerminalColors };
