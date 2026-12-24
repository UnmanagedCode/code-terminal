import type { SessionInfo } from '../api';
import { checkoutLabel } from '../checkout';
import { GivenName } from '../GivenName';
import { CloseIcon } from '../icons';
import { accessLabel } from '../terminal/AccessSwitch';
import { AgentMark } from './AgentMark';

// A press must not take focus from the terminal the user is typing in.
const keepFocus = (e: React.MouseEvent) => e.preventDefault();

// Says that an agent opened a shell no pane shows; `more` others wait their turn.
export function AgentNotice({ shell, more, onShow, onDismiss }: {
  shell: SessionInfo; more: number; onShow(): void;
  // `focused`: the button had focus, so it was pressed by keyboard.
  onDismiss(focused: boolean): void;
}) {
  return (
    <div className="banner agent-notice" role="status">
      <AgentMark bare />
      <span>
        An agent opened <GivenName>{shell.name}</GivenName> in <bdi>{checkoutLabel(shell)}</bdi> · {accessLabel(shell.access)}{more > 0 && ` · ${more} more`}
      </span>
      <button type="button" className="button button-outline" onMouseDown={keepFocus} onClick={onShow}>Show</button>
      <button type="button" className="icon-button" aria-label="Dismiss" title="Dismiss" onMouseDown={keepFocus}
        onClick={(e) => onDismiss(document.activeElement === e.currentTarget)}><CloseIcon /></button>
    </div>
  );
}
