// Who observes one shell, and the menu that stops each of them.
import { useId, useLayoutEffect, useRef } from 'react';
import type { Observer } from '../api';
import { BellIcon, PauseBadgeIcon } from '../icons';
import { Popup } from '../popup/Popup';
import { useMenuButton } from '../popup/useMenuButton';

type Props = {
  // Not empty.
  observers: Observer[];
  onStop(observer: Observer): void;
  onFocusTerminal(): void;
};

export function ObserverMenu({ observers, onStop, onFocusTerminal }: Props) {
  const { opener, close, returnsToTerminal, buttonProps } = useMenuButton(onFocusTerminal);
  // The last observer can end by itself while its menu is open: the button and the menu go together.
  const gone = useRef(() => {});
  gone.current = () => {
    if (document.activeElement?.closest('.observers-menu') && returnsToTerminal()) onFocusTerminal();
  };
  useLayoutEffect(() => () => gone.current(), []);
  const id = useId();
  const paused = observers.some((o) => o.paused);
  const only = observers.length === 1 ? observers[0] : null;

  return (
    <>
      <button type="button" className="observer-button" {...buttonProps(true)}
        aria-label={`Observed by ${observers.map((o) => o.label).join(', ')}${paused ? ', terminal paused' : ''}`}>
        <span className="access-face" aria-hidden="true">
          <span className="access-icon"><BellIcon /></span>
          <span className="observer-long">{only ? <>Observed by <bdi className="observer-label">{only.label}</bdi></> : `${observers.length} observers`}</span>
          <span className="observer-count">{observers.length}</span>
          {paused && <span className="access-badge"><PauseBadgeIcon /></span>}
        </span>
      </button>
      {opener && (
        <Popup label="Observers" opener={opener} className="access-menu observers-menu" onClose={close}>
          <p className="menu-title" aria-hidden="true">Observers</p>
          {observers.map((o) => (
            <div key={o.id} className="observer-row">
              <span id={`${id}-${o.id}`} className="observer-name">
                <bdi>{o.label}</bdi>
                {o.paused && <small>The terminal is paused for it</small>}
              </span>
              <button type="button" role="menuitem" className="menu-item observer-stop" aria-describedby={`${id}-${o.id}`}
                onClick={() => {
                  // With the last one the button goes, so focus cannot return to it.
                  if (observers.length > 1) close(true);
                  else {
                    if (returnsToTerminal()) onFocusTerminal();
                    close(false);
                  }
                  onStop(o);
                }}>Stop observing</button>
            </div>
          ))}
        </Popup>
      )}
    </>
  );
}
