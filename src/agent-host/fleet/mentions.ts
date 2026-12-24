import { carriesOutsideWords, typedWords } from '../../shared/attachedFiles';
import type { FleetTaskRequest } from '../../shared/fleet';
import { parseMentions } from '../../shared/mentions';
import { MIN_ROUTINE_PROMPT_CHARS } from '../../shared/routines';

/** At most this many bots are set to work by one message, however many it names. */
export const MAX_ADDRESSED = 3;

const TITLE_CHARS = 60;
const PROMPT_MAX_CHARS = 20_000;

type BotList = readonly { id: string; name: string; chatOnly?: boolean }[];

/**
 * The background tasks one message in a one-bot chat starts by naming other
 * bots with @ (M5).
 *
 * The message is the owner's, so this is the owner's authority: whom the
 * chat's own bot may hand work to (`delegateTo`) does not come into it. That
 * is also why this must only ever be called with text the owner typed in the
 * app's window, never with a model's reply, a file or a message from a
 * messaging platform. A bot that names another bot goes through `hand_off`,
 * where the owner's list is checked. A file that came with the message is not
 * the owner's typing either: a name in it calls nobody.
 *
 * The bot the chat already belongs to is not given a task (it is answering
 * anyway), a bot that only chats cannot work on one, and a name inside code
 * is text about a bot, not a call to it. Each task carries the whole message
 * with a line saying where it came from, because the other bot sees nothing
 * else. Results come back to `originSessionId` through the inbox.
 */
export function mentionTasks(text: string, currentBotId: string, roster: BotList | { list(): BotList }, originSessionId?: string): FleetTaskRequest[] {
  if (typeof text !== 'string' || !text.includes('@')) return [];
  let bots: BotList;
  try {
    bots = Array.isArray(roster) ? (roster as BotList) : (roster as { list(): BotList }).list();
  } catch {
    return [];
  }
  const { botIds, stripped } = parseMentions(typedWords(text), bots);
  // The whole message goes along, files included, and it may be cut: said here, where it is still whole.
  const othersWords = carriesOutsideWords(text);
  const current = bots.find((bot) => bot.id === currentBotId);
  const out: FleetTaskRequest[] = [];
  for (const id of botIds) {
    if (out.length >= MAX_ADDRESSED) break;
    const bot = bots.find((candidate) => candidate.id === id);
    if (bot === undefined || bot.id === currentBotId || bot.chatOnly === true) continue;
    const words = stripped.replace(/\s+/g, ' ').trim();
    const title = words === '' ? `Asked in a chat` : words.length > TITLE_CHARS ? `${words.slice(0, TITLE_CHARS - 1)}…` : words;
    const head = `The owner named you in a conversation with ${current !== undefined ? `the bot "${current.name}"` : 'another bot'} and wrote the message below. Do the part that is for you; you cannot see the rest of that conversation. Your reply goes back to it.`;
    const prompt = `${head}\n\n${text.trim()}`.slice(0, PROMPT_MAX_CHARS);
    // The head line alone is longer than the shortest task the service accepts; checked so a change to either cannot break the other silently.
    if (prompt.length < MIN_ROUTINE_PROMPT_CHARS) continue;
    out.push({ toBotId: bot.id, title, prompt, ...(originSessionId !== undefined ? { originSessionId } : {}), ...(othersWords ? { othersWords: true } : {}) });
  }
  return out;
}
