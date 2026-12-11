import type { ApprovalDescriber } from '../approvals/describers';

/**
 * A call to a tool server's tool in the owner's words: which server, which
 * tool, and the complete details the tool will be given, laid out to be
 * read. Everything comes from the payload the approval is bound to
 * (`{ server, serverLabel?, tool, arguments }`, built by the agent host's
 * add-on service). The tool's name is the server's own text and the details
 * were written by the bot: both are shown as they are, as text, and nothing
 * is shortened.
 *
 * Null for any other shape, and the complete payload is still shown beneath.
 */
export const describeMcpCall: ApprovalDescriber = (payload) => {
  if (typeof payload !== 'object' || payload === null) return null;
  const { server, serverLabel, tool } = payload as { server?: unknown; serverLabel?: unknown; tool?: unknown };
  if (typeof server !== 'string' || typeof tool !== 'string' || server === '' || tool === '') return null;
  const args = (payload as { arguments?: unknown }).arguments;
  let details: string;
  try {
    details = args === undefined ? '' : (JSON.stringify(args, null, 2) ?? '');
  } catch {
    details = String(args);
  }
  const named = typeof serverLabel === 'string' && serverLabel !== '' && serverLabel !== server ? `${serverLabel} (${server})` : server;
  return {
    title: 'Use a tool from an add-on',
    lines: [
      { label: 'Add-on', value: named },
      { label: 'Tool', value: tool },
    ],
    body: details === '' || details === '{}' ? 'The tool is given no details.' : `What the tool is given:\n${details}`,
  };
};
