import type { DiscordSettings } from '../../../../shared/settings';
import { useAppStore } from '../../state/appStore';
import { discordWithoutPerson } from '../gateway/model';

// Saves run one after another: each reads the settings the previous one
// stored, so two quick ticks cannot overwrite each other.
let queue: Promise<unknown> = Promise.resolve();

/** Applies `change` to the Discord part of settings and saves. False when nothing could be saved. */
export function updateDiscordSettings(change: (current: DiscordSettings) => DiscordSettings): Promise<boolean> {
  const job = async (): Promise<boolean> => {
    const app = useAppStore.getState();
    const settings = app.settings;
    if (settings === null) return false;
    const current = settings.integrations.discord;
    const next = change(current);
    if (next === current) return true;
    return app.saveSettings({ ...settings, integrations: { ...settings.integrations, discord: next } });
  };
  const run = queue.then(job, job);
  queue = run.catch(() => undefined);
  return run;
}

/** Adds or removes one channel from the places the bot may answer. */
export function setChannelAllowed(channelId: string, allowed: boolean): Promise<boolean> {
  return updateDiscordSettings((d) => {
    const has = d.allowedChannelIds.includes(channelId);
    if (has === allowed) return d;
    if (allowed) return { ...d, allowedChannelIds: [...d.allowedChannelIds, channelId] };
    // What the channel allowed goes with it: ticking it again later starts from chat only.
    const { [channelId]: _policy, ...channelPolicies } = d.channelPolicies;
    return { ...d, allowedChannelIds: d.allowedChannelIds.filter((id) => id !== channelId), channelPolicies };
  });
}

/** Takes back an approval: the person's direct messages are no longer answered, and their name, permissions and "this is me" mark are forgotten. */
export function removeApprovedUser(userId: string): Promise<boolean> {
  return updateDiscordSettings((d) => discordWithoutPerson(d, userId));
}

/** Ticked channels plus approved people: the places the bot answers. */
export function placesOf(d: Pick<DiscordSettings, 'allowedChannelIds' | 'allowedUserIds'>): number {
  return d.allowedChannelIds.length + d.allowedUserIds.length;
}
