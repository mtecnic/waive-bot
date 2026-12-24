import type { ToolOutput } from '../../contracts';
import { LIST_IT_NOTE, NO_OTHER_WAY_NOTE, PERMANENT_NOTE, REFUSAL_PREFIX, refusalText, RETRY_NOTE } from '../../tools/refusals';
import { NOT_AN_ANSWER, NOT_ANSWERING } from '../framing';
import type { SheetsProblem } from './client';

/**
 * What a tool of this connection answers. The line for the model is not optional here: a tab or a spreadsheet is
 * named by whoever may edit it, and that name may stand in the line for the page and nowhere near a model's.
 */
export type SheetsOutput = ToolOutput & { modelSummary: string };

/** What a bot is told, and what the conversation shows, when Google Sheets gave no usable answer. Fixed sentences: nothing the service said is repeated. */

const said = (status: ToolOutput['status'] & string, text: string, summary: string, page: string): SheetsOutput => ({ ok: false, status, modelText: `${REFUSAL_PREFIX}${text}`, summary: page, modelSummary: summary, meta: { spillExempt: true } });
/** `summary` is read by models as well, so no name out of a spreadsheet stands in it. `page`: the same with the name, for the person. */
export const refused = (text: string, summary: string, page = summary): SheetsOutput => said('policy_refused', text, summary, page);
export const failed = (text: string, summary: string, page = summary): SheetsOutput => said('error', text, summary, page);

export function signInNeeded(name: string): SheetsOutput {
  return refused(
    `Nobody is signed in to "${name}", or that sign-in has ended, so nothing was sent. ${PERMANENT_NOTE} ${NO_OTHER_WAY_NOTE} Say in your reply that the user needs to sign in with Google again for "${name}" on the Your data page. ${LIST_IT_NOTE}`,
    `Not sent: ${name} needs a new sign-in`,
  );
}

export function notAnswering(name: string): SheetsOutput {
  const summary = `${name} is not answering (signing in got no answer)`;
  return { ok: false, status: 'error', modelText: `FAILED: ${NOT_ANSWERING}: the address where this connection signs in gave no usable answer. ${NOT_AN_ANSWER} ${RETRY_NOTE} Try once more later in this task, or say in your reply that "${name}" could not be reached.`, summary, modelSummary: summary, meta: { spillExempt: true } };
}

const UNSURE = ' It is not known whether the change was made: read the rows again before you ask for it a second time.';

/** `writes`: the request was the change itself, so an answer that never came leaves it open whether it was made. */
export function problemOutput(problem: SheetsProblem, name: string, writes: boolean): SheetsOutput {
  const down = (cause: string, short: string, unsure: boolean, status?: ToolOutput['status']): SheetsOutput => {
    const summary = `${name} is not answering (${short})${unsure ? '; it is not known whether the change was made' : ''}`;
    return {
      ok: false,
      status: status ?? 'error',
      modelText: `FAILED: ${NOT_ANSWERING}: ${cause}. ${NOT_AN_ANSWER}${unsure ? UNSURE : ''} ${RETRY_NOTE} Try once more later in this task, or say in your reply that "${name}" could not be reached.`,
      summary,
      modelSummary: summary,
      meta: { spillExempt: true },
    };
  };
  switch (problem.why) {
    case 'cancelled':
      return { ok: false, status: 'cancelled', modelText: refusalText('cancelled'), summary: 'Stopped', modelSummary: 'Stopped', meta: { spillExempt: true } };
    case 'not-allowed':
      return refused(
        `The app did not send that request, because "${name}" does not cover it (any more). Nothing was sent. ${PERMANENT_NOTE} ${NO_OTHER_WAY_NOTE} Say in your reply what could not be done. ${LIST_IT_NOTE}`,
        `Not sent: ${name} does not cover this`,
      );
    case 'timeout':
      return down('no answer came in time', 'no answer in time', writes && problem.sent, 'timeout');
    case 'connection':
      return down('the connection failed', 'connection failed', writes && problem.sent);
    case 'too-large':
      return failed(`The answer was too large to work with. ${RETRY_NOTE} Ask for fewer rows or columns, with a range.`, `Not read: the answer of ${name} was too large`);
    case 'unreadable':
      return down('its answer could not be read', 'an answer that could not be read', writes);
    case 'status':
      break;
  }
  const { status } = problem;
  if (status === 401) return signInNeeded(name);
  if (status === 403) {
    return refused(
      `Google did not allow this (HTTP 403). ${writes ? 'Nothing was changed. ' : ''}The Google account of the user may not ${writes ? 'change this spreadsheet, or this part of it is protected' : 'open this spreadsheet, or the Google Sheets API is not switched on in their Google project'}. ${PERMANENT_NOTE} ${NO_OTHER_WAY_NOTE} Say so in your reply. ${LIST_IT_NOTE}`,
      `Google did not allow this for ${name} (HTTP 403)`,
    );
  }
  if (status === 404) return refused(`Google no longer finds this spreadsheet (HTTP 404); it may have been deleted. ${PERMANENT_NOTE} Say so in your reply, so that the user can check it.`, `Google no longer finds this spreadsheet (HTTP 404)`);
  if (status === 429) {
    const wait = problem.retryAfterSeconds !== undefined ? ` It asked to wait about ${String(problem.retryAfterSeconds)} seconds.` : '';
    return { ...failed(`Google is asking for a pause because it was called too often (HTTP 429).${wait}${writes ? ' The change was not made.' : ''} ${RETRY_NOTE} Go on with something else first.`, `${name} is asking for a pause (HTTP 429)`), status: 'rate_limited' };
  }
  if (status >= 500) return down(`it reported a fault of its own (HTTP ${String(status)})`, `HTTP ${String(status)}`, writes);
  if (status >= 300 && status < 400) return failed(`The service answered with a redirect (HTTP ${String(status)}), which is never followed. ${PERMANENT_NOTE} Say so in your reply.`, `${name} redirected the call (HTTP ${String(status)}); it was not followed`);
  return failed(
    `Google did not accept the request (HTTP ${String(status)})${writes ? ', so nothing was changed' : ''}. The tab may have been renamed or made smaller in the meantime. ${RETRY_NOTE} List the spreadsheets again and use the names as they are now.`,
    `Google did not accept the request (HTTP ${String(status)})`,
  );
}
