import type { ToolOutput } from '../../contracts';
import { LIST_IT_NOTE, NO_OTHER_WAY_NOTE, PERMANENT_NOTE, REFUSAL_PREFIX, refusalText, RETRY_NOTE } from '../../tools/refusals';
import { NOT_AN_ANSWER, NOT_ANSWERING } from '../framing';
import type { BooksProblem } from './client';

/** What a tool of this connection answers. The line for the model is not optional here: names of customers and suppliers are theirs, and never stand in it. */
export type BooksOutput = ToolOutput & { modelSummary: string };

/** What a bot is told, and what the conversation shows, when QuickBooks gave no usable answer. Fixed sentences: nothing the service said is repeated. */

const said = (status: ToolOutput['status'] & string, text: string, summary: string): BooksOutput => ({ ok: false, status, modelText: `${REFUSAL_PREFIX}${text}`, summary, modelSummary: summary, meta: { spillExempt: true } });
export const refused = (text: string, summary: string): BooksOutput => said('policy_refused', text, summary);
export const failed = (text: string, summary: string): BooksOutput => said('error', text, summary);

export function signInNeeded(name: string): BooksOutput {
  return refused(
    `Nobody is signed in to "${name}", or that sign-in has ended, so nothing was sent. ${PERMANENT_NOTE} ${NO_OTHER_WAY_NOTE} Say in your reply that the user needs to sign in with Intuit again for "${name}" on the Your data page. ${LIST_IT_NOTE}`,
    `Not sent: ${name} needs a new sign-in`,
  );
}

function down(cause: string, short: string, name: string, status: ToolOutput['status'] & string = 'error'): BooksOutput {
  const summary = `${name} is not answering (${short})`;
  return {
    ok: false,
    status,
    modelText: `FAILED: ${NOT_ANSWERING}: ${cause}. ${NOT_AN_ANSWER} ${RETRY_NOTE} Try once more later in this task, or say in your reply that "${name}" could not be reached.`,
    summary,
    modelSummary: summary,
    meta: { spillExempt: true },
  };
}

export const notAnswering = (name: string): BooksOutput => down('the address where this connection signs in gave no usable answer', 'signing in got no answer', name);

export function problemOutput(problem: BooksProblem, name: string): BooksOutput {
  switch (problem.why) {
    case 'cancelled':
      return { ok: false, status: 'cancelled', modelText: refusalText('cancelled'), summary: 'Stopped', modelSummary: 'Stopped', meta: { spillExempt: true } };
    case 'not-allowed':
      return refused(
        `The app did not send that request, because "${name}" does not cover it (any more). Nothing was sent. ${PERMANENT_NOTE} ${NO_OTHER_WAY_NOTE} Say in your reply what could not be done. ${LIST_IT_NOTE}`,
        `Not sent: ${name} does not cover this`,
      );
    case 'timeout':
      return down('no answer came in time', 'no answer in time', name, 'timeout');
    case 'connection':
      return down('the connection failed', 'connection failed', name);
    case 'too-large':
      return failed(`The answer was too large to work with. ${RETRY_NOTE} Ask for fewer entries, or for a shorter time.`, `Not read: the answer of ${name} was too large`);
    case 'unreadable':
      return down('its answer could not be read', 'an answer that could not be read', name);
    case 'status':
      break;
  }
  const { status, code } = problem;
  if (status === 401) return signInNeeded(name);
  if (code === '6190') {
    return refused(`The QuickBooks subscription of this company has ended or was paused, so its books cannot be read. ${PERMANENT_NOTE} Say so in your reply. ${LIST_IT_NOTE}`, `${name}: the QuickBooks subscription is not active`);
  }
  if (status === 403 || code === '120') {
    return refused(
      `QuickBooks did not allow this (HTTP ${String(status)}). The person who signed in may not see this part of the books, or the keys are not for this company. ${PERMANENT_NOTE} ${NO_OTHER_WAY_NOTE} Say so in your reply. ${LIST_IT_NOTE}`,
      `QuickBooks did not allow this for ${name} (HTTP ${String(status)})`,
    );
  }
  if (status === 404 || code === '610') return failed(`QuickBooks has no such entry; it may have been deleted. ${RETRY_NOTE} Look it up again with one of the find tools and use the id given there.`, 'Not opened: QuickBooks has no such entry');
  if (status === 429) {
    return { ...failed(`QuickBooks is asking for a pause because it was called too often (HTTP 429). It wants a full minute without requests. ${RETRY_NOTE} Go on with something else first.`, `${name} is asking for a pause (HTTP 429)`), status: 'rate_limited' };
  }
  if (status >= 500) return down(`it reported a fault of its own (HTTP ${String(status)})`, `HTTP ${String(status)}`, name);
  if (status >= 300 && status < 400) return failed(`The service answered with a redirect (HTTP ${String(status)}), which is never followed. ${PERMANENT_NOTE} Say so in your reply.`, `${name} redirected the call (HTTP ${String(status)}); it was not followed`);
  return failed(
    `QuickBooks did not accept the request (HTTP ${String(status)}${code !== undefined ? `, fault ${code}` : ''}). This is no answer about the books. ${RETRY_NOTE} Ask in a simpler way, with fewer conditions.`,
    `QuickBooks did not accept the request (HTTP ${String(status)}${code !== undefined ? `, fault ${code}` : ''})`,
  );
}
