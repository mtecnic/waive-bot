import { dirname, join } from 'node:path';
import { OWNER_PLACES } from '../../shared/ownerPlaces';
import type { RemindersToOwner } from '../../shared/reminders';
import type { ResultPlace, Routine, RoutineRun } from '../../shared/routines';
import type { TelegramResultPost } from '../../shared/telegramDm';
import { TELEGRAM_STYLE, telegramText } from '../approvals/telegramWords';
import { ResultDelivery, listIn, saveIn } from './delivery';
import type { DeliveryPlace, ResultDeliveryDeps } from './delivery';

/**
 * The places results of scheduled tasks and reminders are sent to, together: the owner's own direct messages on
 * Discord, and their own private chat with the bot on Telegram. Each is a `ResultDelivery` of its own with a file of
 * its own (results/state.json, which is Discord's, and results/telegram.json, the same format). What is here is only
 * what is about both: a task the owner saves with a choice for each, the list the page shows, and passing on what
 * happens.
 */
export const TELEGRAM_DELIVERY: DeliveryPlace = { who: OWNER_PLACES['telegram-dm'], style: TELEGRAM_STYLE, refused: 'refused-by-telegram', logged: 'telegram-dm' };

/** What each place does by itself. The rest of what a delivery needs is the same for both. */
type Way<Post> = Pick<ResultDeliveryDeps, 'online' | 'withdraw'> & { post(message: Post): ReturnType<ResultDeliveryDeps['post']> };

export interface OwnerResultsDeps extends Omit<ResultDeliveryDeps, 'online' | 'withdraw' | 'post'> {
  discord: Way<Parameters<ResultDeliveryDeps['post']>[0]>;
  telegram: Way<TelegramResultPost>;
}

export class OwnerResults {
  private readonly at: Record<ResultPlace, ResultDelivery>;
  /** Always in this order: whoever holds both takes them the same way round. */
  private readonly all: readonly ResultDelivery[];

  constructor({ discord, telegram, ...deps }: OwnerResultsDeps) {
    this.at = {
      'discord-dm': new ResultDelivery({ ...deps, ...discord }),
      'telegram-dm': new ResultDelivery(
        { ...deps, ...telegram, file: join(dirname(deps.file), 'telegram.json'), post: ({ ownerUserId, content }) => telegram.post({ ownerUserId, content: telegramText(content) }) },
        TELEGRAM_DELIVERY,
      ),
    };
    this.all = [this.at['discord-dm'], this.at['telegram-dm']];
  }

  async load(): Promise<void> {
    await Promise.all(this.all.map((delivery) => delivery.load()));
  }

  /** The list of tasks for the page, each with the owner's choices for both places. */
  list(fromHost: () => Promise<unknown>): Promise<unknown> {
    return listIn(this.all, fromHost);
  }

  /** A save from the page: the task goes to the host once, and each place keeps its own choice. */
  save(routine: Routine, toHost: (task: Routine) => Promise<unknown>): Promise<unknown> {
    return saveIn(this.all, routine, toHost);
  }

  async removed(routineId: string): Promise<void> {
    await Promise.all(this.all.map((delivery) => delivery.removed(routineId)));
  }

  reminders(place: ResultPlace): RemindersToOwner {
    return this.at[place].reminders();
  }

  setReminders(place: ResultPlace, on: boolean): Promise<RemindersToOwner> {
    return this.at[place].setReminders(on);
  }

  onRunFinished(run: RoutineRun): void {
    for (const delivery of this.all) delivery.onRunFinished(run);
  }

  onRoutinesChanged(): void {
    for (const delivery of this.all) delivery.onRoutinesChanged();
  }

  onSettingsChanged(): void {
    for (const delivery of this.all) delivery.onSettingsChanged();
  }

  /** The bot's connection to one of them is up (again). */
  onOnline(place: ResultPlace): void {
    this.at[place].onOnline();
  }

  /** Resolves when nothing asked for so far is still under way. For tests. */
  async settled(): Promise<void> {
    await Promise.all(this.all.map((delivery) => delivery.settled()));
  }
}
