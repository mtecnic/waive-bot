import { ENGINE_LABELS, EngineId } from '../../../../shared/engines';
import type { ApprovalDescription } from '../approvals/describers';

/**
 * A request to start one of the owner's coding programs, in the owner's
 * words: which program file, with which options, in which folder, with
 * which task. Everything is copied from the payload the approval is bound
 * to (`EngineRunPayload`), and the complete payload is still shown beneath.
 *
 * A second shape is a question the program itself put while it worked (when
 * it is talked to over ACP). The question's words are the program's, not the
 * app's and not the bot's: they are shown as a quote and the title says who
 * is asking.
 *
 * Null means "not a shape this knows", and the complete payload is then
 * shown as it is.
 */
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** One argument as the owner would have to type it, so that spaces inside an argument stay visible. */
function shown(arg: string): string {
  // For reading, not for a shell: a Windows path keeps its single backslashes, and only a quote inside is marked.
  return /^[A-Za-z0-9_./:=@%+,\\-]+$/.test(arg) ? arg : `"${arg.replace(/"/g, '\\"')}"`;
}

const quote = (text: string): string => `“${text}”`;

export function describeEngineRun(payload: unknown): ApprovalDescription | null {
  if (!isObject(payload) || payload['tool'] !== 'engine') return null;
  const engine = EngineId.safeParse(payload['engine']);
  const program = payload['program'];
  const folder = payload['folder'];
  if (!engine.success || typeof program !== 'string' || typeof folder !== 'string') return null;
  const label = ENGINE_LABELS[engine.data];

  const question = payload['question'];
  if (question !== undefined) {
    if (!isObject(question) || typeof question['title'] !== 'string') return null;
    const detail = typeof question['detail'] === 'string' ? question['detail'] : '';
    const kind = typeof question['kind'] === 'string' ? question['kind'] : '';
    return {
      title: `${label} asks whether it may go on`,
      lines: [
        { label: 'Program', value: program },
        { label: 'Folder', value: folder },
        { label: 'It says it wants to', value: quote(question['title']) },
        ...(kind !== '' ? [{ label: 'Kind of step (its word)', value: quote(kind) }] : []),
      ],
      body: [
        'These are the program\'s own words, not waivebot\'s. waivebot cannot check that the program will do only this. Yes lets it go on with this one step; No tells it to leave the step out.',
        ...(detail !== '' ? [`Details it gave:\n${detail}`] : []),
      ].join('\n\n'),
    };
  }

  const args = payload['args'];
  const task = payload['task'];
  if (!Array.isArray(args) || !args.every((arg): arg is string => typeof arg === 'string') || typeof task !== 'string') return null;
  // The task sits among the options; naming its place keeps the options line readable and the task whole below.
  const options = args.map((arg) => (arg === task ? '(the task below)' : shown(arg))).join(' ');
  return {
    title: `Start ${label} with a task`,
    lines: [
      { label: 'Program', value: program },
      { label: 'Options', value: options === '' ? '(none)' : options },
      { label: 'Folder it works in', value: folder },
    ],
    body: `${label} is a separate program. It will use your own account with its maker and follow its own rules; waivebot cannot limit what it does once it runs.\n\nThe task it is given:\n${task}`,
  };
}
