import type { HostServices, Log } from './contracts';
import type { MainLink } from './mainLink';

/**
 * Appends to the audit log, which the main process owns and chains. A write
 * that fails is logged and swallowed: losing an audit line must not turn a
 * finished action into a failed one, and the action itself is already bound
 * by its approval.
 */
export function createAuditClient(link: Pick<MainLink, 'appendAudit'>, log: Log): HostServices['audit'] {
  return {
    async append(entry) {
      try {
        await link.appendAudit(entry);
      } catch (err) {
        log('audit write failed', err);
      }
    },
  };
}
