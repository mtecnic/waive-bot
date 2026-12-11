import { splitMessage as splitAt } from '../core/split';

/** resources/message.mdx, Create Message: "Message contents (up to 2000 characters)". */
export const DISCORD_MESSAGE_LIMIT = 2000;

/** The gateway's splitter (core/split.ts) at Discord's length limit. */
export function splitMessage(text: string, limit: number = DISCORD_MESSAGE_LIMIT): string[] {
  return splitAt(text, limit);
}
