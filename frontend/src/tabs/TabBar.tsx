// One tab per open checkout, with its actions menu, a + that opens the picker, and at the far end the way to cct.
import { useCallback, useRef, useState } from 'react';
import { AgentMark } from '../agents/AgentMark';
import { checkoutKey, checkoutLabel, type Checkout } from '../checkout';
import { CloseIcon, EllipsisVerticalIcon, PlusIcon, TerminalIcon } from '../icons';
import { TabMenu, type MenuItem } from './TabMenu';

type AgentShellCount = { running: number; ended: number };

function showAgentShells({ running, ended }: AgentShellCount): string {
  const n = running + ended;
  const shells = n === 1 ? 'shell' : 'shells';
  if (running === 0) return `Show ${n} ended agent ${shells}`;
  return `Show ${n} agent ${shells}${ended ? ` (${ended} ended)` : ''}`;
}

type Props = {
  tabs: Checkout[];
  active: number;
  // Why a tab's checkout no longer exists in cc; null while it does.
  goneReason(c: Checkout): string | null;
  // How many shells agents opened in a tab's checkout that no pane shows.
  agentShells(c: Checkout): AgentShellCount;
  onShowAgentShells(index: number): void;
  onActivate(index: number): void;
  onClose(index: number): void;
  onCloseOthers(index: number): void;
  onOpenPicker(): void;
  onOpenCct(): void;
  onError(e: unknown): void;
};

export function TabBar({ tabs, active, goneReason, agentShells, onShowAgentShells, onActivate, onClose, onCloseOthers, onOpenPicker, onOpenCct, onError }: Props) {
  const [menuFor, setMenuFor] = useState<number | null>(null);
  const moreButtons = useRef(new Map<string, HTMLButtonElement>());
  const closeMenu = useCallback((refocus: boolean) => {
    setMenuFor((i) => {
      if (refocus && i !== null) queueMicrotask(() => moreButtons.current.get(String(i))?.focus());
      return null;
    });
  }, []);

  const itemsFor = (i: number, agents: AgentShellCount): MenuItem[] => [
    ...(agents.running + agents.ended > 0 ? [{ label: showAgentShells(agents), run: () => onShowAgentShells(i) }] : []),
    { label: 'Close', run: () => onClose(i) },
    ...(tabs.length > 1 ? [{ label: 'Close others', run: () => onCloseOthers(i) }] : []),
    { label: 'Copy name', run: () => { navigator.clipboard.writeText(checkoutLabel(tabs[i])).catch(onError); } },
  ];

  return (
    <div className="tabbar">
      <div className="tabs" role="tablist" aria-label="Open checkouts">
        {tabs.map((c, i) => {
          const label = checkoutLabel(c);
          const gone = goneReason(c);
          const agents = agentShells(c);
          const more = `Actions for ${label}${agents.running ? `, ${agents.running} agent ${agents.running === 1 ? 'shell' : 'shells'} not shown` : ''}`;
          return (
            <div key={checkoutKey(c)} className={`tab${i === active ? ' tab-active' : ''}${gone ? ' tab-gone' : ''}`}
              onContextMenu={(e) => { e.preventDefault(); setMenuFor(i); }}>
              <button type="button" role="tab" className="tab-label" aria-selected={i === active} title={gone ? `${label}: ${gone}` : label}
                onClick={() => onActivate(i)}>{label}</button>
              <button type="button" className="icon-button tab-button tab-more" aria-label={more} title={agents.running ? more : undefined} aria-haspopup="menu" aria-expanded={menuFor === i}
                ref={(el) => { if (el) moreButtons.current.set(String(i), el); else moreButtons.current.delete(String(i)); }}
                onClick={() => setMenuFor(menuFor === i ? null : i)}>{agents.running > 0 && <AgentMark count={agents.running} />}<EllipsisVerticalIcon /></button>
              <button type="button" className="icon-button tab-button" aria-label={`Close ${label}`} onClick={() => onClose(i)}><CloseIcon /></button>
              {menuFor === i && <TabMenu label={`Actions for ${label}`} items={itemsFor(i, agents)} opener={moreButtons.current.get(String(i))!} onClose={closeMenu} />}
            </div>
          );
        })}
      </div>
      <button type="button" className="icon-button" aria-label="Open checkout" title="Open checkout" onClick={onOpenPicker}><PlusIcon /></button>
      <div className="tabbar-aside">
        <button type="button" className="icon-button" aria-label="Use these shells from your own terminal" title="Use these shells from your own terminal" onClick={onOpenCct}><TerminalIcon /></button>
      </div>
    </div>
  );
}
