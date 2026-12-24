import { DISCORD_CONTENT_MAX } from '../../shared/discordApprovals';
import type { ApprovalItem } from '../../shared/approvals';
import type { DmStyle } from './dmStyle';
import { approvalMessage, exact as exactFor, inline as inlineFor, plainName } from './requestWords';
import type { ApprovalMessage, Shown } from './requestWords';

/**
 * How a message to the owner is written for Discord: which characters mean something there, what is put before them,
 * and which addresses are not made pressable. What the messages say is in requestWords.ts and results/words.ts.
 */

const DISCORD_HOST = /(?:^|\.)discord(?:app)?\.[a-z]+\.?$/i;
/** The start of an address of Discord's own, wherever it stands: an invitation inside another address is one too. */
const DISCORD_ADDRESS = /(discord(?:app)?)\.(?=(?:gg|com|gifts?|new)(?![a-z0-9]))/giu;

/** Every character Discord gives a meaning, with a backslash before it, and a gap or a backslash in what it reads as an address. */
function escaped(text: string): string {
  return (
    text
      .replace(/[\\*_~`|>#[\]<@]/g, '\\$&')
      // Other kinds of address (steam://, discord://) are not made pressable.
      .replace(/:(?=\/\/)/g, '\\:')
      .replace(DISCORD_ADDRESS, '$1 . ')
      // A pile of accents on one letter would be drawn over the lines above and below it.
      .replace(/(\p{M}{4})\p{M}+/gu, '$1')
  );
}

export const DISCORD_STYLE: DmStyle = {
  name: 'Discord',
  maxChars: DISCORD_CONTENT_MAX,
  // Four messages hold less than 8,000 characters.
  maxWords: 12_000,
  bold: (text) => `**${text}**`,
  span: (text) => `\`${text}\``,
  block: (text) => `\`\`\`\n${text}\n\`\`\``,
  endsSpan: '`',
  endsBlock: '```',
  takenOut: null,
  botName: plainName,
  sentence: (text) => text,
  quote: { line: '> ', cost: 3, whole: (lines) => lines },
  pieces: (stretch) => escaped(stretch).split(/( +)/),
  // Between angle brackets, which asks Discord for no preview.
  address: (href) => `<${href}>`,
  // Discord draws a card with a "Join" button for an invitation.
  isOwnAddress: (url) => DISCORD_HOST.test(url.hostname) || url.href.search(DISCORD_ADDRESS) !== -1,
  // Never between a backslash and what it is for.
  cutAt: (piece, end) => ((/\\*$/.exec(piece.slice(0, end))?.[0].length ?? 0) % 2 === 1 && end > 1 ? end - 1 : end),
};

export const exact = (text: string, limit: number): Shown => exactFor(DISCORD_STYLE, text, limit);
export const inline = (text: string, limit?: number, strict?: boolean): Shown => inlineFor(DISCORD_STYLE, text, limit, strict);
export const discordApprovalMessage = (item: ApprovalItem, options: { carrierName?: string } = {}): ApprovalMessage => approvalMessage(DISCORD_STYLE, item, options);
export { queuedApprovedWords } from './requestWords';
