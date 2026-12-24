/**
 * How one messaging service is written for: the messages this process puts into the owner's own direct messages
 * there, which are requests to answer (requestWords.ts), results of scheduled tasks and reminders
 * (results/words.ts). What those say is the same everywhere; this is how it is said so that the service shows it as
 * it stands and acts on nothing in it. There are two, `DISCORD_STYLE` (discordWords.ts) and `TELEGRAM_STYLE`
 * (telegramWords.ts).
 *
 * A message is one string all the way through this process, also while it waits on disk. For Discord it is the text
 * as it is posted, with Discord's own marks in it. For Telegram the marks are characters that no text here can hold,
 * and the last step before the agent host turns them into positions (`telegramText`).
 */
export interface DmStyle {
  /** As it stands in a sentence. */
  name: 'Discord' | 'Telegram';
  /** The longest message there, in UTF-16 units. */
  maxChars: number;
  /** More of a bot's text than this is not looked at: more than the messages of one result can hold. */
  maxWords: number;

  bold(text: string): string;
  /** A value on one line, and a value as a block of its own: shown character for character, and nothing in it can be pressed. */
  span(text: string): string;
  block(text: string): string;
  /** What in a value would end a span or a block early, so that a value with it cannot be shown whole. Null: nothing can. */
  endsSpan: string | null;
  endsBlock: string | null;
  /** Characters the service is believed to take out of a text, so that a value with one cannot be shown exactly. Null: none are known. */
  takenOut: RegExp | null;
  /** A bot's name inside one of the app's own sentences. */
  botName(name: string): string;
  /** One of the app's own sentences that has something in it which was found and not written by the app. */
  sentence(text: string): string;

  /** A bot's words as a quotation: what stands before each line, how much a line takes besides its text, and what goes round the whole. */
  quote: { line: string; cost: number; whole(lines: string): string };
  /**
   * A whole stretch of a bot's line between two addresses, with everything broken up that the service would act on,
   * as pieces that are not cut in two (words and spaces). Never for a part of a stretch: a word cut in two would be
   * put together again on the way.
   */
  pieces(stretch: string): string[];
  /** An http(s) address as `URL.href` has it, to be pressed. */
  address(href: string): string;
  /** An address that does more on this service than open a page. It is shown as words and cannot be pressed. */
  isOwnAddress(url: URL): boolean;
  /** Where a piece longer than a message is cut, when it should be at `end`: never so that the rest comes to mean something. */
  cutAt(piece: string, end: number): number;
}
