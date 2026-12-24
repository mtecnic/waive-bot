import { DISCORD_OWNER_NEEDS, discordOwner, discordOwnerProblem } from './discordOwner';
import type { DiscordOwner, DiscordOwnerProblem } from './discordOwner';
import type { ResultPlace } from './routines';
import type { Settings } from './settings';
import { TELEGRAM_OWNER_NEEDS, telegramOwner, telegramOwnerProblem } from './telegramOwner';

/**
 * The two places outside the app where the owner can be reached by the app itself: their own direct messages on
 * Discord and their own private chat with the bot on Telegram. What is said here is all that the rest has to know
 * about who that is; how a message looks there and how it gets there is described where it is written and sent.
 */
export type PlaceOwner = DiscordOwner;
export type OwnerProblem = DiscordOwnerProblem;

type Integrations = Pick<Settings['integrations'], 'discord' | 'telegram'>;

export interface OwnerPlace {
  id: ResultPlace;
  /** As it stands in a sentence. */
  name: 'Discord' | 'Telegram';
  owner(integrations: Integrations): PlaceOwner | null;
  /** What stands in the way of sending the owner anything there; null when nothing does. */
  problem(integrations: Integrations): OwnerProblem | null;
  /** The same in words for the owner, with what to do about it. */
  needs: Record<OwnerProblem, string>;
}

export const OWNER_PLACES: Record<ResultPlace, OwnerPlace> = {
  'discord-dm': {
    id: 'discord-dm',
    name: 'Discord',
    owner: ({ discord }) => discordOwner(discord),
    problem: ({ discord }) => discordOwnerProblem(discord),
    needs: DISCORD_OWNER_NEEDS,
  },
  'telegram-dm': {
    id: 'telegram-dm',
    name: 'Telegram',
    owner: ({ telegram }) => telegramOwner(telegram),
    problem: ({ telegram }) => telegramOwnerProblem(telegram),
    needs: TELEGRAM_OWNER_NEEDS,
  },
};
