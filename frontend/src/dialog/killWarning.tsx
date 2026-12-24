import { Fragment, type ReactNode } from 'react';
import type { SessionInfo } from '../api';
import { GivenName } from '../GivenName';

// What closing tabs kills. `rows`: their running shells; null when they could not be listed.
// The shells agents opened are named, since the user may not have seen them.
export function killWarning(rows: SessionInfo[] | null): ReactNode {
  if (rows === null) return 'Running shells, if any, will be killed, including ones agents opened.';
  const total = `${rows.length} running ${rows.length === 1 ? 'shell' : 'shells'} will be killed.`;
  const agents = rows.filter((s) => s.openedBy === 'agent');
  if (!agents.length) return total;
  const names = agents.map((s, i) => <Fragment key={s.id}>{i > 0 && ', '}<GivenName>{s.name}</GivenName></Fragment>);
  const which = rows.length === 1 ? 'An agent opened it' : agents.length === 1 ? 'An agent opened 1 of them' : `Agents opened ${agents.length} of them`;
  return <>{total} {which}: {names}.</>;
}
