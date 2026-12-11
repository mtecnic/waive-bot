import type { Settings } from '../shared/settings';
import { createApprovalsClient } from './approvalsClient';
import { createAuditClient } from './auditClient';
import type {
  BudgetMeter,
  CommandRunner,
  HostServices,
  Log,
  MemoryStore,
  Roster,
  RunRegistry,
  SchedulerApi,
  SpillStore,
} from './contracts';
import type { MainLink } from './mainLink';

export interface HostServiceParts {
  /** The control channel to the main process, which answers approvals, audit, secrets and sandbox policy. */
  link: Pick<
    MainLink,
    | 'requestApproval'
    | 'redeemApproval'
    | 'cancelApprovalsForRun'
    | 'appendAudit'
    | 'resolveBotSecret'
    | 'sandboxPolicy'
    | 'resolveMailboxSecret'
    | 'resolveConnectorSecret'
  >;
  models: HostServices['models'];
  deferred: HostServices['deferred'];
  mail: HostServices['mail'];
  calendar: HostServices['calendar'];
  attachments: HostServices['attachments'];
  connectors: HostServices['connectors'];
  meter: BudgetMeter;
  memory: MemoryStore;
  roster: Roster;
  runs: RunRegistry;
  runner: CommandRunner;
  spill: SpillStore;
  scheduler: SchedulerApi;
  runSubagent: HostServices['runSubagent'];
  brokerFetch: HostServices['brokerFetch'];
  search: HostServices['search'];
  browser: HostServices['browser'];
  skills: HostServices['skills'];
  mcp: HostServices['mcp'];
  fleet: HostServices['fleet'];
  goals: HostServices['goals'];
  traces: HostServices['traces'];
  engines: HostServices['engines'];
  desktop: HostServices['desktop'];
  worktrees: HostServices['worktrees'];
  settings(): Settings;
  now?(): Date;
  log: Log;
}

/** Assembles what tools and the loop reach outside themselves. Holds no state of its own. */
export function createHostServices(parts: HostServiceParts): HostServices {
  return {
    approvals: createApprovalsClient(parts.link),
    audit: createAuditClient(parts.link, parts.log),
    secrets: {
      resolveBotSecret: (botId, name, origin, via) => parts.link.resolveBotSecret(botId, name, origin, via !== undefined ? { via } : undefined),
      resolveMailbox: (mailboxId, botId, use, fresh) => parts.link.resolveMailboxSecret(mailboxId, botId, use, fresh),
      resolveConnector: (connectorId, botId, via) => parts.link.resolveConnectorSecret(connectorId, botId, via !== undefined ? { via } : undefined),
    },
    brokerFetch: parts.brokerFetch,
    models: parts.models,
    deferred: parts.deferred,
    mail: parts.mail,
    calendar: parts.calendar,
    attachments: parts.attachments,
    connectors: parts.connectors,
    policy: { sandbox: (botId, opts) => parts.link.sandboxPolicy(botId, opts) },
    meter: parts.meter,
    memory: parts.memory,
    roster: parts.roster,
    runs: parts.runs,
    runner: parts.runner,
    spill: parts.spill,
    scheduler: parts.scheduler,
    runSubagent: parts.runSubagent,
    search: parts.search,
    browser: parts.browser,
    skills: parts.skills,
    mcp: parts.mcp,
    fleet: parts.fleet,
    goals: parts.goals,
    traces: parts.traces,
    engines: parts.engines,
    desktop: parts.desktop,
    worktrees: parts.worktrees,
    settings: parts.settings,
    now: parts.now ?? (() => new Date()),
  };
}
