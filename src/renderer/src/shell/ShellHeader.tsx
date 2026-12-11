import { RunBadge } from '../features/chat/RunBadge';
import { MetersBar } from '../features/meters/MetersBar';

/** A thin strip above every view: what is running and what it is costing. Takes no room while both are empty. */
export function ShellHeader() {
  return (
    <div className="shell-header">
      <RunBadge />
      <MetersBar />
    </div>
  );
}
