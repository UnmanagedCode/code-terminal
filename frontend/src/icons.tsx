// Inline icons (no icon package). Decorative: the button carries the accessible name.
const base = { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, 'aria-hidden': true } as const;

export const SplitRowIcon = () => (
  <svg {...base}><rect x="2" y="2.5" width="12" height="11" rx="1.5" /><path d="M8 2.5v11" /></svg>
);
export const SplitColIcon = () => (
  <svg {...base}><rect x="2" y="2.5" width="12" height="11" rx="1.5" /><path d="M2 8h12" /></svg>
);
export const CloseIcon = () => (
  <svg {...base}><path d="M4 4l8 8M12 4l-8 8" /></svg>
);
export const PlusIcon = () => (
  <svg {...base}><path d="M8 3v10M3 8h10" /></svg>
);
export const EllipsisVerticalIcon = () => (
  <svg {...base}><circle cx="8" cy="3.5" r="0.75" /><circle cx="8" cy="8" r="0.75" /><circle cx="8" cy="12.5" r="0.75" /></svg>
);
export const ChevronRightIcon = () => (
  <svg {...base}><path d="M6 3.5L10.5 8 6 12.5" /></svg>
);
export const ChevronDownIcon = () => (
  <svg {...base}><path d="M3.5 6L8 10.5 12.5 6" /></svg>
);
export const TerminalIcon = () => (
  <svg {...base}><rect x="1.5" y="2.5" width="13" height="11" rx="1.5" /><path d="M4.5 6l2 2-2 2M8 10.5h3.5" /></svg>
);
export const LockIcon = () => (
  <svg {...base}><rect x="3" y="7" width="10" height="6.5" rx="1.5" /><path d="M5.5 7V5a2.5 2.5 0 015 0v2" /></svg>
);
export const EyeIcon = () => (
  <svg {...base}><path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z" /><circle cx="8" cy="8" r="2" /></svg>
);
export const KeyboardIcon = () => (
  <svg {...base}><rect x="1.5" y="4" width="13" height="8" rx="1.5" /><path d="M4 6.5h.5M6.5 6.5h.5M9 6.5h.5M11.5 6.5h.5M5 9.5h6" /></svg>
);
export const RobotIcon = () => (
  <svg {...base}><rect x="3" y="5" width="10" height="8" rx="2" /><path d="M8 5V2.5M6 8.5v1M10 8.5v1M1.5 8v2M14.5 8v2" /></svg>
);
export const PauseIcon = () => (
  <svg {...base}><circle cx="8" cy="8" r="6" /><path d="M6.5 5.8v4.4M9.5 5.8v4.4" /></svg>
);
export const BellIcon = () => (
  <svg {...base}><path d="M3.5 11.5h9c-1-1-1.25-2-1.25-4a3.25 3.25 0 00-6.5 0c0 2-.25 3-1.25 4zM6.75 13.5h2.5" /></svg>
);
// The two bars on a filled badge, over a button's corner.
export const PauseBadgeIcon = () => (
  <svg width="12" height="12" viewBox="0 0 12 12"><path d="M4.5 3.5v5M7.5 3.5v5" stroke="currentColor" strokeWidth="1.5" /></svg>
);
