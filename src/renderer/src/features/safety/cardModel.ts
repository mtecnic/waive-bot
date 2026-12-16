import type { Settings } from '../../../../shared/settings';
import { assessTrifecta, TRIFECTA_LEGS } from '../../../../shared/trifecta';
import type { TrifectaFacts } from '../../../../shared/trifecta';
import type { TrifectaLeg } from '../../../../shared/trifecta';

/**
 * What the notice on a bot's page says (SEC5), worked out from the rule's
 * answer alone so it can be tested without a window. The page never judges
 * anything itself: the rule in shared/trifecta.ts is what main enforces.
 */
export const LEG_TITLES: Record<TrifectaLeg, string> = {
  'untrusted-content': 'It reads things written by strangers',
  'private-data': 'It can see your private information',
  outbound: 'It has a way to send things out without you seeing each one',
};

/** What is held back, in the order the owner would meet it. Always the same four: the gate closes all of them together. */
export const HELD_BACK: readonly string[] = [
  'Every web page it wants to read asks for your OK, each time. Its commands, its browser and its page watches get no internet at all.',
  'Every email it wants to send waits for your OK, even where a standing rule would have let it through.',
  'Every add-on tool asks first, including the ones marked as only reading.',
  'People who write to it on Discord, Telegram or Slack get words only: it uses no tools for them.',
];

export const OVERRIDE_LABEL = 'I understand. Let this bot do all three';

/** Said as well for a bot set to "Trusted" or "Full auto": what those levels do not get while it is held back. */
export const HELD_BACK_LEVELS =
  '"Trusted" and "Full auto" give it nothing more than "Auto inside its folder" for anything that reaches outside this PC: its add-on tools, its browser, connections, databases, coding programs, your other apps and invitations all ask as they would there.';

/** What is still held back for a bot at "Full auto" whose owner accepted the risk: the asking stops, the rest stays. */
export const HELD_BACK_AFTER_ACCEPTING: readonly string[] = [
  'Its commands, its browser and its page watches get no internet at all.',
  'Every email it wants to send waits for your OK, even where a standing rule would have let it through.',
  'People who write to it on Discord, Telegram or Slack get words only: it uses no tools for them.',
];

export interface TrifectaCardModel {
  /** False: the page shows nothing. */
  shown: boolean;
  /** The bot itself holds all three. */
  complete: boolean;
  legs: { leg: TrifectaLeg; title: string; reasons: string[] }[];
  /** Whether anything is being held back for this bot right now. */
  held: boolean;
  heldBack: readonly string[];
  /** The tick box is offered only where this bot itself holds all three. */
  overrideOffered: boolean;
  overridden: boolean;
  /** Names of other bots that hold all three without your yes and may hand this one work. */
  heldByOthers: string[];
  /**
   * The box "I accept this risk for this bot" is offered: the bot is set to "Full auto" and is held back, or the
   * box is already ticked (so it can always be unticked).
   */
  riskOffered: boolean;
  /** That box is ticked and counts: the bot is set to "Full auto". */
  riskAccepted: boolean;
}

/**
 * `facts` is what the command runner measured on this computer (see `programsHeldOffline`), so the card counts
 * the same things the main process counts when it holds a bot back. Left out, nothing counts as measured.
 */
export function trifectaCardModel(settings: Settings, botId: string, facts: TrifectaFacts = {}): TrifectaCardModel {
  const assessment = assessTrifecta(settings, botId, facts);
  const names = new Map(settings.bots.map((bot) => [bot.id, bot.name]));
  const heldByOthers = assessment.heldBy.filter((id) => id !== botId).map((id) => names.get(id) ?? id);
  const bot = settings.bots.find((entry) => entry.id === botId);
  const level = bot?.preset ?? 'ask';
  const ticked = bot?.acceptsGateRisk === true;
  const riskAccepted = assessment.gated && level === 'full' && ticked;
  return {
    shown: assessment.risky || heldByOthers.length > 0 || (level === 'full' && ticked),
    complete: assessment.risky,
    legs: assessment.risky ? TRIFECTA_LEGS.map((leg) => ({ leg, title: LEG_TITLES[leg], reasons: assessment.legs[leg] })) : [],
    held: assessment.gated,
    heldBack: riskAccepted ? HELD_BACK_AFTER_ACCEPTING : level === 'trusted' || level === 'full' ? [...HELD_BACK, HELD_BACK_LEVELS] : HELD_BACK,
    overrideOffered: assessment.risky,
    overridden: assessment.overridden,
    heldByOthers,
    riskOffered: level === 'full' && (assessment.gated || ticked),
    riskAccepted,
  };
}
