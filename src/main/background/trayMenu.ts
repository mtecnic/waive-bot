export type TrayAction = 'open' | 'approvals' | 'pause' | 'resume' | 'quit';

export type TrayMenuEntry = { type: 'item'; action: TrayAction; label: string } | { type: 'separator' };

export interface TrayFacts {
  /** Requests waiting for the owner's answer. */
  pendingApprovals: number;
  /** "Pause all bots" is on. */
  paused: boolean;
}

/** "2 requests are waiting", in the words used wherever a count of approvals is shown outside the window. */
export function approvalsLine(count: number): string {
  if (count <= 0) return 'Approvals: nothing is waiting';
  return count === 1 ? 'Approvals: 1 request is waiting' : `Approvals: ${count} requests are waiting`;
}

/**
 * The menu of the icon in the notification area. Counts and fixed words
 * only: what a request is about is shown inside the app's window, where the
 * owner can read all of it, never in a menu that anyone passing can open.
 */
export function trayMenuModel(facts: TrayFacts): TrayMenuEntry[] {
  return [
    { type: 'item', action: 'open', label: 'Open waivebot' },
    { type: 'item', action: 'approvals', label: approvalsLine(facts.pendingApprovals) },
    { type: 'separator' },
    facts.paused ? { type: 'item', action: 'resume', label: 'Resume all bots' } : { type: 'item', action: 'pause', label: 'Pause all bots' },
    { type: 'separator' },
    { type: 'item', action: 'quit', label: 'Quit waivebot' },
  ];
}

/** What the icon says when the pointer rests on it. */
export function trayTooltip(facts: TrayFacts): string {
  if (facts.paused) return 'waivebot: all bots are paused';
  if (facts.pendingApprovals > 0) return `waivebot: ${facts.pendingApprovals === 1 ? '1 request is' : `${facts.pendingApprovals} requests are`} waiting for your answer`;
  return 'waivebot is running';
}
