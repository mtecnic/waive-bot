import { DEFAULT_BOT_ID } from '../../../../shared/bots';
import type { Settings } from '../../../../shared/settings';

/** Settings with the everyday bot working in `folder`. Other bots and everything else stay as they are. */
export function withWorkspace(settings: Settings, folder: string): Settings {
  return { ...settings, bots: settings.bots.map((bot) => (bot.id === DEFAULT_BOT_ID ? { ...bot, workspaceRoot: folder } : bot)) };
}
