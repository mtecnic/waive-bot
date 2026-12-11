import type { ProviderError, ProviderErrorKind } from './events';
import type { GatewayPlatform } from './gateway';

/**
 * Words about a failed model call that more than one tier needs: the chat
 * page, the Activity page and the agent host's own log. Everything here is
 * counts, names and fixed sentences. The content of a request is never part
 * of it.
 */

const NAME_MAX = 120;

/** One short line: no line breaks, no control characters, cut to fit inside a sentence. */
function shortLine(text: string): string {
  const line =
    text
      .split(/\r?\n/)
      .map((part) => part.replace(/\p{Cc}+/gu, ' ').replace(/\s+/g, ' ').trim())
      .find((part) => part !== '') ?? '';
  return line.length > NAME_MAX ? `${line.slice(0, NAME_MAX)}...` : line;
}

/**
 * What the server called its fault. The classifier's own reading when there
 * is one; otherwise the first line of the message without the status prefix
 * the app put in front of it.
 */
export function serverErrorName(error: Pick<ProviderError, 'serverSaid' | 'message' | 'status'>): string {
  const said = shortLine(error.serverSaid ?? '');
  if (said !== '') return said;
  const fromMessage = shortLine(error.message.replace(/^HTTP \d{3}(?::\s*)?/, ''));
  if (fromMessage !== '') return fromMessage;
  return error.status !== undefined ? `HTTP ${String(error.status)}` : 'no name given';
}

/** The sentence the owner reads in the app when the model server answered with a fault of its own. */
export function serverErrorSentence(error: Pick<ProviderError, 'serverSaid' | 'message' | 'status'>): string {
  const name = serverErrorName(error).replace(/[.\s]+$/, '');
  return `The model server reported an error: ${name}. Trying again is unlikely to help; check the server's log.`;
}

/**
 * The shape of one request to a model: how big it was and what it offered.
 * Recorded when the call fails, so the owner can see what differed from a
 * request that works (a short prompt, no tools). Never any of its text.
 */
export interface RequestShape {
  /** Estimated, with the project's one estimator. */
  promptTokens: number;
  messages: number;
  tools: number;
  maxOutputTokens?: number;
  temperature?: number;
  topP?: number;
  /** Set when the request answered someone on a messaging platform. */
  platform?: GatewayPlatform;
}

const PLATFORM_NAMES: Record<GatewayPlatform, string> = { discord: 'Discord', telegram: 'Telegram', slack: 'Slack' };

/** A count as a person would say it: "about 180", "about 12,300". Rounded, because it is an estimate. */
function about(tokens: number): string {
  const n = Math.max(0, Math.round(tokens));
  const step = n < 100 ? 1 : n < 1000 ? 10 : 100;
  return (Math.round(n / step) * step).toLocaleString('en-US');
}

const plural = (n: number, one: string, many: string): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** "Request: about 180 tokens in 2 messages, no tools, from Discord." */
export function shapeSentence(shape: RequestShape): string {
  const parts = [`about ${about(shape.promptTokens)} tokens in ${plural(shape.messages, 'message', 'messages')}`, shape.tools === 0 ? 'no tools' : `${plural(shape.tools, 'tool', 'tools')} offered`];
  if (shape.maxOutputTokens !== undefined) parts.push(`reply limit ${shape.maxOutputTokens.toLocaleString('en-US')} tokens`);
  if (shape.temperature !== undefined) parts.push(`temperature ${String(shape.temperature)}`);
  if (shape.topP !== undefined) parts.push(`top_p ${String(shape.topP)}`);
  parts.push(shape.platform !== undefined ? `from ${PLATFORM_NAMES[shape.platform]}` : 'from the app');
  return `Request: ${parts.join(', ')}.`;
}

/** What each kind of failure is called on the Activity page. Fixed words; a server's own name is added for a server fault only. */
const FAILURE_WORDS: Record<ProviderErrorKind, string> = {
  auth: 'The model server did not accept the key.',
  rate_limit: 'The model server asked to slow down.',
  overloaded: 'The model server was too busy to answer.',
  server_error: 'The model server reported an error.',
  timeout: 'The model server took too long to answer.',
  billing: 'The account for the model has no credit left.',
  model_not_found: 'The model server does not have this model.',
  context_overflow: 'The conversation was too long for the model.',
  bad_request: 'The model server did not accept the request.',
  refusal: 'The model declined to answer.',
  network: 'The model server could not be reached.',
  unknown: 'Something went wrong while talking to the model.',
};

const isKind = (value: string): value is ProviderErrorKind => Object.hasOwn(FAILURE_WORDS, value);

/**
 * The whole line for the Activity page: what went wrong, then the shape.
 * "The model server reported an error (MissingTritonVariant). Request: about
 * 180 tokens in 2 messages, no tools, from Discord."
 */
export function failedCallSentence(kind: ProviderErrorKind, name: string | undefined, shape: RequestShape): string {
  const words = FAILURE_WORDS[kind];
  const named = kind === 'server_error' && name !== undefined && name !== '' ? `${words.slice(0, -1)} (${name.replace(/[.\s]+$/, '')}).` : words;
  return `${named} ${shapeSentence(shape)}`;
}

/**
 * The same facts as one line of `key=value` pairs, for the audit record's
 * detail field and the host's log. The server's name for its fault comes
 * last because it may hold spaces.
 */
export function shapeDetail(shape: RequestShape, name?: string): string {
  const parts = [`tokens=${String(Math.max(0, Math.round(shape.promptTokens)))}`, `messages=${String(shape.messages)}`, `tools=${String(shape.tools)}`];
  if (shape.maxOutputTokens !== undefined) parts.push(`max_output=${String(shape.maxOutputTokens)}`);
  if (shape.temperature !== undefined) parts.push(`temperature=${String(shape.temperature)}`);
  if (shape.topP !== undefined) parts.push(`top_p=${String(shape.topP)}`);
  parts.push(`via=${shape.platform ?? 'app'}`);
  const said = name === undefined ? '' : shortLine(name);
  if (said !== '') parts.push(`error=${said}`);
  return parts.join(' ');
}

/** Reads a line written by `shapeDetail` back. Null when it is not one. */
export function parseShapeDetail(detail: string | undefined): { shape: RequestShape; name?: string } | null {
  if (detail === undefined) return null;
  const at = detail.indexOf(' error=');
  const head = at === -1 ? detail : detail.slice(0, at);
  const facts: Record<string, string> = {};
  for (const part of head.split(/\s+/)) {
    const eq = part.indexOf('=');
    if (eq > 0) facts[part.slice(0, eq)] = part.slice(eq + 1);
  }
  const count = (key: string): number | undefined => {
    const raw = facts[key];
    if (raw === undefined || !/^\d+(\.\d+)?$/.test(raw)) return undefined;
    return Number(raw);
  };
  const promptTokens = count('tokens');
  const messages = count('messages');
  const tools = count('tools');
  if (promptTokens === undefined || messages === undefined || tools === undefined) return null;
  const shape: RequestShape = { promptTokens, messages, tools };
  const maxOutputTokens = count('max_output');
  if (maxOutputTokens !== undefined) shape.maxOutputTokens = maxOutputTokens;
  const temperature = count('temperature');
  if (temperature !== undefined) shape.temperature = temperature;
  const topP = count('top_p');
  if (topP !== undefined) shape.topP = topP;
  const via = facts['via'];
  if (via === 'discord' || via === 'telegram' || via === 'slack') shape.platform = via;
  const name = at === -1 ? '' : shortLine(detail.slice(at + ' error='.length));
  return { shape, ...(name !== '' ? { name } : {}) };
}

/** An audit row about a failed model call as a sentence, or null when the row does not carry a shape. */
export function describeFailedCall(status: string, detail: string | undefined): string | null {
  const parsed = parseShapeDetail(detail);
  if (parsed === null) return null;
  return failedCallSentence(isKind(status) ? status : 'unknown', parsed.name, parsed.shape);
}
