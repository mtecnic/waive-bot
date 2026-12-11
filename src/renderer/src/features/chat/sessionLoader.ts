import { chatStore } from './store';

/** Fetches what the host stored for the conversation that is open and shows it. */
export async function refreshOpenSession(): Promise<void> {
  const id = chatStore.getState().sessionId;
  try {
    chatStore.getState().acceptView(id, await window.waivebot.sessions.read(id));
  } catch {
    // The host is not up yet or the conversation cannot be read: what is on screen stays.
    chatStore.getState().acceptView(id, null);
  }
}

/**
 * Opens a stored conversation in the chat column. A task still running in the
 * one that was on screen keeps running; the run badge leads back to it.
 */
export async function loadSession(id: string, readOnly: boolean, groupId?: string): Promise<void> {
  chatStore.getState().openSession(id, readOnly, groupId);
  await refreshOpenSession();
}
