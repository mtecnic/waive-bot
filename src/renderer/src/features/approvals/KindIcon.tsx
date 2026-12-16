import type { ApprovalKind } from '../../../../shared/approvals';
import { Icon } from '../../shell/icons';
import type { IconName } from '../../shell/icons';

/** The small picture that goes with each kind of action, so the kind can be told before a word is read. */
const KIND_ICON: Record<ApprovalKind, IconName> = {
  'tool-call': 'file',
  command: 'terminal',
  'network-request': 'tools',
  delete: 'trash',
  plan: 'plan',
  'mail-send': 'mail',
  'mail-change': 'mail',
  'calendar-event': 'calendar',
  'connector-call': 'connectors',
  'db-statement': 'connectors',
  browser: 'tools',
  'mcp-call': 'plug',
  'engine-run': 'terminal',
  desktop: 'screen',
};

/** Decoration in front of a request's summary line. The summary says the same in words, so this is hidden from a screen reader. */
export function KindIcon({ kind }: { kind: ApprovalKind }) {
  return (
    <span className="approval-kind-icon" data-approval-kind={kind} aria-hidden="true">
      <Icon name={KIND_ICON[kind]} size={18} />
    </span>
  );
}
