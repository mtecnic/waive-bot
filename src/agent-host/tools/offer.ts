import type { BotDefinition } from '../../shared/bots';
import { connectorsForBot } from '../../shared/connectorTools';
import { mailAccessFor, NO_MAIL_ACCESS } from '../../shared/mailAccess';
import { mcpServersForBot } from '../../shared/mcp';
import type { HostServices, OfferCtx } from '../contracts';

/** Nothing set up: the starting point for tests and for a host that cannot tell. */
export const NOTHING_CONFIGURED: OfferCtx['configured'] = {
  memory: false,
  scheduler: false,
  mail: NO_MAIL_ACCESS,
  documents: false,
  connectors: [],
  search: false,
  browser: false,
  skills: false,
  mcp: [],
  fleet: false,
  engines: [],
  desktop: false,
};

/**
 * What is set up for a bot right now, as the tools' `available` checks see
 * it. One function, used where the tool list is built and again where a
 * call is checked against it, so the two can never disagree. This decides
 * only what is offered: whether a mailbox or a connector may really be used
 * is decided again, by the main process, when its credential is asked for.
 */
export function configuredFor(
  bot: BotDefinition,
  services: Pick<HostServices, 'scheduler' | 'settings' | 'attachments'> & Partial<Pick<HostServices, 'search' | 'browser' | 'mcp' | 'engines' | 'desktop'>>,
): OfferCtx['configured'] {
  // A service that cannot answer counts as not set up.
  let scheduler: boolean;
  try {
    scheduler = services.scheduler.status().available;
  } catch {
    scheduler = false;
  }
  let documents: boolean;
  try {
    documents = services.attachments.available();
  } catch {
    documents = false;
  }
  const answers = (ask: (() => boolean) | undefined): boolean => {
    try {
      return ask?.() === true;
    } catch {
      return false;
    }
  };
  const search = answers(services.search === undefined ? undefined : () => services.search?.configured() === true);
  const browser = answers(services.browser === undefined ? undefined : () => services.browser?.available() === true);
  let mail = NO_MAIL_ACCESS;
  let connectors: string[] = [];
  let mcp: string[] = [];
  let fleet = false;
  try {
    const settings = services.settings();
    mail = mailAccessFor(settings, bot.id);
    connectors = connectorsForBot(settings.connectors, bot.tools).map((connector) => connector.id);
    // Only servers that are connected right now: a tool whose server is down is not offered.
    const ready = new Set(services.mcp?.readyServerIds() ?? []);
    mcp = mcpServersForBot(settings.mcp.servers, bot.tools).filter((id) => ready.has(id));
    // Work can be handed only to a bot that still exists.
    fleet = bot.delegateTo.some((id) => id !== bot.id && settings.bots.some((other) => other.id === id));
  } catch {
    // Settings that cannot be read mean nothing extra is offered.
  }
  // The owner's coding programs that are switched on and were found, as the engine service last saw them.
  let engines: string[];
  try {
    engines = [...(services.engines?.ready() ?? [])];
  } catch {
    engines = [];
  }
  const desktop = answers(services.desktop === undefined ? undefined : () => services.desktop?.available() === true);
  return { memory: bot.memoryScope !== 'none', scheduler, mail, documents, connectors, search, browser, skills: bot.skills.length > 0, mcp, fleet, engines, desktop };
}
