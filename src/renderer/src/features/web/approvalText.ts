import type { ApprovalDescriber } from '../approvals/describers';

/**
 * A browser request in the owner's words. The payload is
 * `browserPayload(...)` from shared/browser.ts, the exact object the
 * approval is bound to, and the main process checks the answer against that
 * same object.
 *
 * Nothing is shown here that is not in the payload. The site is the
 * payload's own `host`, never a name taken from a page, so a page cannot
 * make a request look like it is about another site. For typing, the box and
 * the complete text are in the payload too: the text is shown whole as the
 * request's body (the page scrolls it, nothing is cut), and a yes covers
 * exactly those characters and no others.
 */
const HOST_SHAPE = /^[a-z0-9.:[\]-]{1,260}$/;

export const describeBrowser: ApprovalDescriber = (payload) => {
  if (typeof payload !== 'object' || payload === null) return null;
  const { tool, op, host } = payload as { tool?: unknown; op?: unknown; host?: unknown };
  if (tool !== 'browser' || typeof host !== 'string' || host === '' || (op !== 'open' && op !== 'type')) return null;
  // A host that is not shaped like one did not come from the app; it is not dressed up as a website.
  if (!HOST_SHAPE.test(host)) return null;
  if (op === 'open') {
    return {
      title: 'Open a website',
      lines: [
        { label: 'Website', value: host },
        {
          label: 'What happens',
          value: 'The bot opens pages on this site in its own browser window and reads them. The window does not have your sign-ins. If you choose "always", this bot may open this one site without asking again; other sites still ask.',
        },
      ],
    };
  }
  const { field, label, text, submit } = payload as { field?: unknown; label?: unknown; text?: unknown; submit?: unknown };
  // A typing request that does not say what is typed is not one this app made; it gets no friendly card.
  if (typeof field !== 'number' || typeof label !== 'string' || typeof text !== 'string' || typeof submit !== 'boolean') return null;
  return {
    title: submit ? 'Type into a website and send the form' : 'Type into a website',
    lines: [
      { label: 'Website', value: host },
      // The label is the page's own wording for the box. It is shown as a name, in quotes, and nothing more.
      { label: 'Box on the page', value: `"${label}" (box ${field})` },
      { label: 'Length', value: text.length === 1 ? '1 character' : `${text.length} characters` },
      {
        label: 'What happens',
        value: submit
          ? 'The bot types exactly the text below into this box and sends the form, so the site receives it.'
          : 'The bot types exactly the text below into this box. The form is not sent by this step.',
      },
      { label: 'Asked every time', value: 'A yes for typing is never allowed in advance: there is no "always allow" for it. This yes is for this one time, this site and exactly this text.' },
    ],
    body: text,
  };
};
