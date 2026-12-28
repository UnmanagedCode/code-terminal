// A pane's header: who opened the shell, what runs in it, what agents may do with
// it, and the pane's actions. Every variant is in the DOM; container queries in
// index.css choose by the header's own width, and its height never changes.
import type { ReactNode } from 'react';
import { AgentMark } from '../agents/AgentMark';
import { CloseIcon, PauseIcon, SplitColIcon, SplitRowIcon } from '../icons';
import type { SplitDir } from '../layout/tree';
import { HELD_TEXT } from './AccessSwitch';

type Props = {
  // The name an agent gave the shell it opened; null for a shell the user opened.
  agentName: string | null;
  // What the program calls itself, or the checkout for a user's shell without a title.
  title: string;
  held: boolean;
  // The observers' button; null while nobody observes.
  observers: ReactNode;
  // The access switch; null while no level is known.
  access: ReactNode;
  onSplit(dir: SplitDir): void;
  onClose(): void;
};

export function PaneHeader({ agentName, title, held, observers, access, onSplit, onClose }: Props) {
  return (
    <header className="pane-header">
      <div className={`pane-bar${agentName !== null ? ' pane-bar-agent' : ''}${held ? ' pane-bar-held' : ''}${observers ? ' pane-bar-observed' : ''}`}>
        {agentName !== null && <AgentMark />}
        <span className="pane-names">
          {agentName !== null && <bdi className="pane-name" title={agentName}>{agentName}</bdi>}
          <bdi className="pane-title" title={title}>{title}</bdi>
        </span>
        {held && (
          <span className="pane-hint">
            <PauseIcon />
            <span className="hint-text"><span className="hint-why">{HELD_TEXT.why}</span><span className="hint-colon">: </span><span className="hint-remedy">{HELD_TEXT.remedy}</span></span>
          </span>
        )}
        {observers}
        {access}
        <span className="pane-actions">
          <button type="button" className="icon-button pane-split" aria-label="Split side by side" title="Split side by side" onClick={() => onSplit('row')}><SplitRowIcon /></button>
          <button type="button" className="icon-button pane-split" aria-label="Split stacked" title="Split stacked" onClick={() => onSplit('col')}><SplitColIcon /></button>
          <button type="button" className="icon-button" aria-label="Close shell" title="Close shell" onClick={onClose}><CloseIcon /></button>
        </span>
      </div>
    </header>
  );
}
