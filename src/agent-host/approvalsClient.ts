import type { HostServices } from './contracts';
import type { MainLink } from './mainLink';

/**
 * The host's only route to an approval: it asks the main process and waits.
 * Rules, grants, the inbox and the decision all live there. Nothing in the
 * agent host, and nothing a model, a file or a web page says, can produce an
 * approval; this client can only relay main's answer.
 */
export function createApprovalsClient(
  link: Pick<MainLink, 'requestApproval' | 'redeemApproval' | 'cancelApprovalsForRun'>,
): HostServices['approvals'] {
  return {
    request: (input, signal, onWaiting, recall) => link.requestApproval(input, signal, onWaiting, recall),
    redeem: (token, payload) => link.redeemApproval(token, payload),
    cancelRun: (runId) => link.cancelApprovalsForRun(runId),
  };
}
