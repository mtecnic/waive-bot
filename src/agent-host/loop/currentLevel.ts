import type { PermissionPreset } from '../../shared/sandbox';
import type { ApprovalDecision } from '../../shared/approvals';
import type { HostServices } from '../contracts';

/** Tells that the owner chose another level somewhere: in a conversation, or on a bot's page. */
export interface LevelChanges {
  subscribe(changed: () => void): () => void;
}

export interface LevelNow {
  /** The level in force for the conversation at this moment. */
  level: PermissionPreset;
  /** The same as it goes to the main process with a request; absent where it is the bot's own. */
  chatPreset?: PermissionPreset;
}

/** The one list of who wants to know. A listener that fails does not keep the others from being told. */
export function createLevelChanges(log: (message: string, error?: unknown) => void): LevelChanges & { changed(): void } {
  const listeners = new Set<() => void>();
  return {
    subscribe(changed) {
      listeners.add(changed);
      return () => {
        listeners.delete(changed);
      };
    },
    changed() {
      for (const listener of [...listeners]) {
        try {
          listener();
        } catch (err) {
          log('could not follow a change of level', err);
        }
      }
    },
  };
}

/**
 * Approvals for one turn, asked for at the level that is in force when they are asked, and again when the owner
 * chooses another one while a request waits for them. Without this a level counted from the bot's next step only:
 * the question on screen, and the other actions of the same reply, still ran by the level that was left.
 *
 * Nothing is decided here. The waiting request is withdrawn and the same one is made again; the main process
 * judges it from the start by its own table and rules, exactly as if it had come in now. It may let it run, refuse
 * it, or ask the owner once more. An answer already given to the first request counts and is handed on.
 */
export function approvalsAtCurrentLevel(base: HostServices['approvals'], now: () => LevelNow, changes: LevelChanges | undefined): HostServices['approvals'] {
  return {
    async request(input, signal, onWaiting): Promise<ApprovalDecision> {
      const { chatPreset: _asPrepared, ...request } = input;
      for (;;) {
        const { level, chatPreset } = now();
        const moved = new AbortController();
        const stopFollowing = changes?.subscribe(() => {
          if (now().level !== level) moved.abort();
        });
        let decision: ApprovalDecision;
        try {
          decision = await base.request({ ...request, ...(chatPreset !== undefined ? { chatPreset } : {}) }, AbortSignal.any([signal, moved.signal]), onWaiting);
        } finally {
          stopFollowing?.();
        }
        if (decision.outcome !== 'cancelled' || signal.aborted || !moved.signal.aborted) return decision;
      }
    },
    redeem: (token, payload) => base.redeem(token, payload),
    cancelRun: (runId) => base.cancelRun(runId),
  };
}
