import type { AuditInput } from '../../shared/audit';
import type { BotDefinition } from '../../shared/bots';

type Trust = Pick<BotDefinition, 'id' | 'preset' | 'acceptsGateRisk'>;

/**
 * The activity-log lines for a change of how much a bot may do without
 * asking: one line when a bot's level changes, and one whenever the owner's
 * "I accept this risk for this bot" (Full auto only) is switched on or off.
 * Both are settings edits like any other, so without this the log would show
 * what a bot did unasked and never since when it was allowed to.
 *
 * A bot that is new is logged only when it starts above "ask for
 * everything", which is where every bot starts; a bot that was removed can
 * do nothing any more and is not logged here.
 *
 * Pure: identifiers and levels only.
 */
export function trustChanges(before: readonly Trust[], after: readonly Trust[]): AuditInput[] {
  const out: AuditInput[] = [];
  const was = new Map(before.map((bot) => [bot.id, bot]));
  for (const bot of after) {
    const old = was.get(bot.id);
    const oldLevel = old?.preset ?? 'ask';
    if (oldLevel !== bot.preset) {
      out.push({ kind: 'grant', botId: bot.id, action: 'trust-level', status: 'changed', resource: `bot ${bot.id}`, detail: `${oldLevel} -> ${bot.preset}${old === undefined ? ' (new bot)' : ''}` });
    }
    const had = old?.acceptsGateRisk === true;
    const has = bot.acceptsGateRisk === true;
    if (had !== has) {
      out.push({
        kind: 'grant',
        botId: bot.id,
        action: 'gate-risk',
        status: has ? 'accepted' : 'withdrawn',
        resource: `bot ${bot.id}`,
        detail: has ? `the owner accepted the risky combination for this bot; counts at level full (now ${bot.preset})` : 'the rule on risky combinations applies to this bot again',
      });
    }
  }
  return out;
}
