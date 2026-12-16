/** The app's main places. Kept here, free of the page's state, so the list of places can be tested on its own. */
export type AppView = 'chat' | 'approvals' | 'bots' | 'fleet' | 'routines' | 'mail' | 'gateway' | 'connectors' | 'tools' | 'memory' | 'activity' | 'review' | 'flows' | 'power';

/** `when` decides whether an item is listed at all; without it the item is always there. */
interface NavItem {
  view: AppView;
  label: string;
  when?(state: { simple: boolean; reviewsWaiting: number; reviewedBots: number }): boolean;
}

const ITEMS: NavItem[] = [
  { view: 'chat', label: 'Chat' },
  { view: 'approvals', label: 'Approvals' },
  // Listed only when there is something to look at, or a bot is set to have its changes reviewed.
  { view: 'review', label: 'Changes to review', when: (s) => s.reviewsWaiting > 0 || s.reviewedBots > 0 },
  { view: 'bots', label: 'Bots' },
  { view: 'fleet', label: 'Team' },
  { view: 'routines', label: 'Scheduled tasks' },
  { view: 'mail', label: 'Mail' },
  { view: 'gateway', label: 'Messaging' },
  { view: 'connectors', label: 'Your data' },
  { view: 'tools', label: 'Web and add-ons' },
  { view: 'memory', label: 'Memory' },
  // For people who asked for more: simple mode leaves both out.
  { view: 'flows', label: 'Workflows', when: (s) => !s.simple },
  { view: 'power', label: 'Power tools', when: (s) => !s.simple },
  { view: 'activity', label: 'Activity' },
];

/**
 * Which group each place belongs to. The rail leaves a little room between groups and nothing else marks them:
 * what you do every day, your bots and their work, what they can reach, and what they keep and leave behind.
 */
export const NAV_GROUP: Record<AppView, 'daily' | 'bots' | 'reach' | 'record'> = {
  chat: 'daily',
  approvals: 'daily',
  review: 'daily',
  bots: 'bots',
  fleet: 'bots',
  routines: 'bots',
  mail: 'reach',
  gateway: 'reach',
  connectors: 'reach',
  tools: 'reach',
  memory: 'record',
  flows: 'record',
  power: 'record',
  activity: 'record',
};

/** The places listed in the rail for this state, in order. Pure, so the rule that simple mode stays uncluttered is a unit test. */
export function navItemsFor(state: { simple: boolean; reviewsWaiting: number; reviewedBots: number }): { view: AppView; label: string }[] {
  return ITEMS.filter((item) => item.when === undefined || item.when(state)).map(({ view, label }) => ({ view, label }));
}
