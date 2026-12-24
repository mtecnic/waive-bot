import { create } from 'zustand';
import type { WhenForm } from './schedule';

/** A scheduled task as the form holds it while it is being written. */
export interface Draft {
  /** Null for a task that has not been saved yet. */
  id: string | null;
  /**
   * The id the task will be saved under. It is chosen when the form opens, because a task that another app
   * starts needs its signing secret in the app's safe, under this id, before it may be saved at all.
   */
  saveId: string;
  name: string;
  prompt: string;
  botId: string;
  heartbeat: boolean;
  /** "Only reminds me": the text is shown when it is due, and no bot runs. */
  remind?: boolean;
  when: WhenForm;
  /** For a task that mail starts: how many runs an hour at most. */
  maxRunsPerHour: number;
  /** For a task with a time: run once, late, when a time passed while the app was not running. Unset means yes. */
  catchUp?: boolean;
  /** ...unless it would be more than this many hours late. Unset means a day. */
  catchUpHours?: number;
  /** "Send me the result": also to the owner's direct messages on Discord. Unset means in the app only. */
  toDiscord?: boolean;
  /** The same for the owner's private chat with their bot on Telegram. */
  toTelegram?: boolean;
  /** For a task with a time, on Windows: end the computer's sleep for it. Unset means no. */
  wake?: boolean;
}

type DraftUpdate = Draft | null | ((current: Draft | null) => Draft | null);

interface RoutineDraftState {
  draft: Draft | null;
  setDraft(next: DraftUpdate): void;
}

/**
 * The scheduled task being written, kept for as long as the window is open
 * instead of with the page. The form sends its owner to other pages (to
 * share a folder, to connect a mailbox) and other pages send them back; with
 * the draft held by the page itself, every such trip threw away the name and
 * the instructions typed so far. It is not written to disk: closing the app
 * discards an unsaved task, as closing the form does.
 */
export const routineDraftStore = create<RoutineDraftState>((set) => ({
  draft: null,
  setDraft: (next) => set((state) => ({ draft: typeof next === 'function' ? next(state.draft) : next })),
}));

/** The draft and its setter, in the shape of `useState`. */
export function useRoutineDraft(): [Draft | null, (next: DraftUpdate) => void] {
  const draft = routineDraftStore((state) => state.draft);
  const setDraft = routineDraftStore((state) => state.setDraft);
  return [draft, setDraft];
}
