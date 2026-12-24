import type { RunSummary } from '../../../../shared/runs';

/**
 * The run the badge speaks for: the user's own chat task before background
 * work, and among equals the one that needs an answer, then the oldest.
 * Helper bots started by another run are part of that run and get no badge.
 */
export function badgeRun(runs: readonly RunSummary[]): RunSummary | null {
  const top = runs.filter((run) => run.parentId === undefined);
  const rank = (run: RunSummary): number => (run.kind === 'chat' && run.carryOn === undefined ? 0 : 2) + (run.state === 'waiting-approval' ? 0 : 1);
  const sorted = [...top].sort((a, b) => rank(a) - rank(b) || (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : 0));
  return sorted[0] ?? null;
}

export function badgeText(run: RunSummary, more: number): string {
  if (run.carryOn !== undefined && run.state === 'running') return `${run.botName} is carrying on by itself with work that came back${more > 0 ? `, and ${String(more)} more` : ''}`;
  const what = run.title.trim() === '' ? run.botName : `“${run.title.trim()}”`;
  const state = run.state === 'waiting-approval' ? 'Waiting for your OK in' : run.state === 'stopping' ? 'Stopping in' : 'Running in';
  return `${state} ${what}${more > 0 ? ` and ${String(more)} more` : ''}`;
}
