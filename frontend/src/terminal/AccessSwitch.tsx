// What agents may do with one shell, and the menu that changes it.
import { useId, useState } from 'react';
import { ACCESS_LEVELS, type AccessLevel } from '../../../shared/terminal.js';
import { ChevronDownIcon, EyeIcon, KeyboardIcon, LockIcon, PauseBadgeIcon, PauseIcon } from '../icons';
import { Popup } from '../popup/Popup';
import { useMenuButton } from '../popup/useMenuButton';

const LEVELS: Record<AccessLevel, { label: string; short: string; about: string; Icon: () => React.ReactNode }> = {
  private: { label: 'Private', short: 'Private', about: 'Agents see only that this shell exists.', Icon: LockIcon },
  read: { label: 'Agents can read', short: 'Read', about: 'Agents see the screen and the output.', Icon: EyeIcon },
  type: { label: 'Agents can type', short: 'Type', about: 'Agents read it and type into it.', Icon: KeyboardIcon },
};
export const accessLabel = (level: AccessLevel): string => LEVELS[level].label;

// Why agents cannot type, and what ends it.
export const HELD_TEXT = { why: "Agents can't type yet", remedy: 'press Enter or Ctrl+C' };

type Props = {
  // The last level the backend confirmed, also while a change is under way.
  level: AccessLevel;
  // The user has typed at the shell's prompt, which has kept agents from typing for a while.
  held: boolean;
  // Settles once the change is confirmed or has failed; never rejects.
  onChange(level: AccessLevel): Promise<void>;
  onFocusTerminal(): void;
};

export function AccessSwitch({ level, held, onChange, onFocusTerminal }: Props) {
  const { opener, close, buttonProps } = useMenuButton(onFocusTerminal);
  const [busy, setBusy] = useState(false);
  const id = useId();
  const { label, short, Icon } = LEVELS[level];

  const choose = (next: AccessLevel) => {
    close(true);
    if (next === level) return;
    setBusy(true);
    void onChange(next).finally(() => setBusy(false));
  };

  return (
    <>
      <button type="button" className="access-switch" data-level={level} {...buttonProps(!busy)}
        aria-label={`Agent access: ${label}${held ? ', agents wait until you press Enter or Ctrl+C' : ''}`}
        aria-busy={busy}>
        <span className="access-face" aria-hidden="true">
          <span className="access-icon"><Icon /></span>
          <span className="access-long">{label}</span>
          <span className="access-short">{short}</span>
          <span className="access-chevron"><ChevronDownIcon /></span>
          {held && <span className="access-badge"><PauseBadgeIcon /></span>}
        </span>
      </button>
      {opener && (
        <Popup label="Agent access" opener={opener} className="access-menu" onClose={close}>
          <p className="menu-title" aria-hidden="true">Agent access</p>
          {held && <p className="menu-held"><PauseIcon /><span>{HELD_TEXT.why}: {HELD_TEXT.remedy}</span></p>}
          {ACCESS_LEVELS.map((l) => (
            <button key={l} type="button" role="menuitemradio" className="menu-item access-item" aria-checked={l === level}
              aria-labelledby={`${id}-${l}`} aria-describedby={`${id}-${l}-about`} onClick={() => choose(l)}>
              <span className="access-dot" />
              <span id={`${id}-${l}`}>{LEVELS[l].label}</span>
              <small id={`${id}-${l}-about`}>{LEVELS[l].about}</small>
            </button>
          ))}
        </Popup>
      )}
    </>
  );
}
