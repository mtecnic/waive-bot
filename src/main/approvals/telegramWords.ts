import type { ApprovalItem } from '../../shared/approvals';
import { TELEGRAM_CONTENT_MAX } from '../../shared/telegramDm';
import type { TelegramText } from '../../shared/telegramDm';
import type { DmStyle } from './dmStyle';
import { withoutHidden } from '../../shared/plainText';
import { approvalMessage, plainName } from './requestWords';
import type { ApprovalMessage } from './requestWords';

/**
 * How a message to the owner is written for Telegram. What the messages say is in requestWords.ts and
 * results/words.ts.
 *
 * Telegram takes a plain text and a list of what is bold, a value or a quotation in it, by position
 * (core.telegram.org/bots/api, sendMessage: `entities`). So nothing written in the text can make formatting or end a
 * quotation, and nothing has to be escaped. While a message is made and while it waits, the positions stand in it as
 * private-use characters, which `withoutHidden`, `exact` and `inline` let no text of anybody's bring along;
 * `telegramText` takes them out.
 *
 * What formatting cannot stop: Telegram's apps make some things in a plain text pressable by themselves (the
 * documentation lists them under MessageEntity). A pressed "/word" is sent to the bot as the owner's own message, a
 * pressed "@name" opens a chat with that account, and an address of Telegram's own opens an invitation or a chat
 * inside the app. So these are broken up in everything the app did not write itself (`unpressable`). Inside a value
 * (`code`, `pre`) nothing is changed, because there it must be shown exactly: the documentation says that such a part
 * holds no other entity.
 */

const MARKS = { bold: ['\ue100', '\ue101'], code: ['\ue102', '\ue103'], pre: ['\ue104', '\ue105'], blockquote: ['\ue106', '\ue107'] } as const;
type Mark = keyof typeof MARKS;
const OPENS = new Map<string, Mark>(Object.entries(MARKS).map(([type, [start]]) => [start, type as Mark]));
const CLOSES = new Set<string>(Object.values(MARKS).map(([, end]) => end));
const marked = (type: Mark, text: string): string => `${MARKS[type][0]}${text}${MARKS[type][1]}`;

/** The message as Telegram takes it: the text, and what the marks in it stood for, by position in UTF-16 units. */
export function telegramText(written: string): TelegramText {
  let text = '';
  const entities: TelegramText['entities'] = [];
  const open: TelegramText['entities'] = [];
  const close = (): void => {
    const entity = open.pop();
    if (entity === undefined) return;
    entity.length = text.length - entity.offset;
    if (entity.length === 0) entities.splice(entities.indexOf(entity), 1);
  };
  for (const part of written.split(/([\ue100-\ue107])/)) {
    const type = OPENS.get(part);
    if (type !== undefined) {
      const entity = { type, offset: text.length, length: 0 };
      open.push(entity);
      entities.push(entity);
    } else if (CLOSES.has(part)) close();
    else text += part;
  }
  // The end of a message that had to be cut.
  while (open.length > 0) close();
  return { text, entities };
}

/**
 * Three marks that are set on the character before them: a ring, a double line under it and one over it. Telegram's
 * server is believed to take these out of every text, and to look for commands and addresses only then. That is from
 * memory of its public source code. The documentation does not say it, and it was not tried.
 */
const TAKEN_OUT = /[\u030a\u0333\u033f]/u;
const ALL_TAKEN_OUT = new RegExp(TAKEN_OUT, 'gu');
/**
 * The text as Telegram would have it after that. First every letter and its accent become one character where there
 * is one, so that an Å written as an A and a ring stays an Å; and once more at the end, for what the marks stood between.
 */
const withoutTakenOut = (text: string): string => text.normalize('NFC').replace(ALL_TAKEN_OUT, '').normalize('NFC');

/** Stands between two characters without being seen: Telegram then has no word, tag or address there. */
const UNSEEN = '\u200b';
/** The start of an address of Telegram's own, with or without "https://" before it. */
const TELEGRAM_ADDRESS = /(?<![a-z0-9-])(t|telegram)\.(?=\p{M}*(?:me|dog|org)(?![a-z0-9-]))/giu;
/** Such a site, any name under it (name.t.me is the same as t.me/name), and the names Telegram opens in a browser of its own. */
const TELEGRAM_HOST = /(?:^|\.)(?:t\.me|telegram\.(?:me|dog|org)|[^.]+\.ton)\.?$/i;

/**
 * A text in which Telegram's apps find nothing to press. What would do something when it is pressed (send a command,
 * open a chat, follow a link inside Telegram) gets a gap that can be seen, because a blank ends such a word whatever
 * the app thinks of characters with no width. What would only look something up or open the page it names (#tags,
 * $names, bare site names, mail addresses) gets one that cannot be seen, so that file names and addresses stay easy to
 * read. The end of the text counts as followed by a word, because an address may be put behind it. An accent between a
 * sign and its word counts for nothing: whether Telegram minds it is not known.
 */
export function unpressable(text: string): string {
  return (
    withoutTakenOut(text)
      // Other kinds of address (tg://, ton://).
      .replace(/:(?=\p{M}*\/\p{M}*\/)/gu, ': ')
      .replace(TELEGRAM_ADDRESS, '$1 . ')
      // A command: a slash that does not stand behind a letter or a digit, as the one in "and/or" does.
      .replace(/(?<![A-Za-z0-9_])\/(?=\p{M}*(?:\w|$))/gu, '/ ')
      .replace(/(?<![A-Za-z0-9_])@(?=\p{M}*(?:\w|$))/gu, '@ ')
      // What is left is the @ in the middle of a mail address.
      .replace(/([@#\uff03$])(?=[^\s\u200b]|$)/g, `$1${UNSEEN}`)
      // A number with dots in it that could be a computer's address, and every other dot that does not stand between two digits.
      .replace(/\d+(?:\.\d+){3,}/g, (address) => address.replaceAll('.', `.${UNSEEN}`))
      .replace(/([.\u3002\uff0e\uff61])(?=[^\s.\u200b]|$)/gu, (dot, _same, at: number, all: string) => (/\d/.test(all[at - 1] ?? '') && /\d/.test(all[at + 1] ?? '') ? dot : `${dot}${UNSEEN}`))
      // A pile of accents on one letter would be drawn over the lines above and below it.
      .replace(/(\p{M}{4})\p{M}+/gu, '$1')
  );
}

export const TELEGRAM_STYLE: DmStyle = {
  name: 'Telegram',
  maxChars: TELEGRAM_CONTENT_MAX,
  // Four messages hold less than 16,400 characters.
  maxWords: 20_000,
  bold: (text) => marked('bold', text),
  span: (text) => marked('code', text),
  block: (text) => marked('pre', text),
  endsSpan: null,
  endsBlock: null,
  takenOut: TAKEN_OUT,
  botName: (name) => unpressable(plainName(withoutHidden(name))),
  sentence: unpressable,
  quote: { line: '', cost: 1, whole: (lines) => marked('blockquote', lines) },
  // Every blank is a piece of its own: at the end of a message a run of them is left out one by one, and never all of
  // them with a word still fitting behind, which would close a gap.
  pieces: (stretch) => unpressable(stretch).split(/( )/),
  address: (href) => href,
  isOwnAddress: (url) => TELEGRAM_HOST.test(url.hostname) || url.href.search(TELEGRAM_ADDRESS) !== -1,
  // The slash in "and/or" is no command because of the letter before it: that letter goes with it to the next message.
  cutAt: (piece, end) => (piece[end] === '/' && end > 1 ? end - 1 : end),
};

export const telegramApprovalMessage = (item: ApprovalItem, options: { carrierName?: string } = {}): ApprovalMessage => approvalMessage(TELEGRAM_STYLE, item, options);
