import { RobotIcon } from '../icons';

// The chip that means "an agent opened this", everywhere on the page. With `count`
// or `bare` the text beside it says so, and the chip is decoration.
export function AgentMark({ count, bare = false }: { count?: number; bare?: boolean }) {
  if (count !== undefined || bare) return <span className="agent-mark" aria-hidden="true"><RobotIcon />{count}</span>;
  return <span className="agent-mark" role="img" aria-label="Opened by an agent" title="Opened by an agent"><RobotIcon /><span className="agent-word">Agent</span></span>;
}
