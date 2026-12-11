import type { ModelRef, Settings } from '../../../../shared/settings';
import { splitModelRef } from '../../../../shared/settings';
import { MAX_TRANSCRIPT_CHARS } from '../../../../shared/voice';
import type { ChatItem } from './model';

// Small decisions of the chat view, kept free of the page so they can be tested.

/** The most that speech or the quick-entry window may add to the message box in one go. */
export const MAX_INSERTED_CHARS = MAX_TRANSCRIPT_CHARS;

/**
 * What is in the message box after text arrived from outside it (something
 * spoken, or typed into the quick-entry window). The text is added after
 * what the owner already typed, never in its place, and nothing is sent:
 * what was heard is a draft for the owner to read. Control characters are
 * dropped, so a transcript cannot carry anything but words into the box.
 */
export function addInsertedText(typed: string, inserted: string): string {
  const clean = [...inserted]
    .filter((ch) => ch === '\n' || ch === '\t' || ch.charCodeAt(0) >= 32)
    .join('')
    .trim()
    .slice(0, MAX_INSERTED_CHARS);
  if (clean === '') return typed;
  if (typed.trim() === '') return clean;
  return `${typed}${/\s$/.test(typed) ? '' : ' '}${clean}`;
}

/**
 * The newest turn, when it changed files and its task is not known yet (so
 * its changes cannot be undone yet). A turn can be drawn as several blocks.
 */
export function turnWithoutTask(messages: readonly ChatItem[]): string | null {
  const last = messages[messages.length - 1];
  if (last === undefined || last.role !== 'assistant' || last.streaming) return null;
  const blocks = messages.filter((m) => m.role === 'assistant' && m.turnId === last.turnId);
  if (blocks.some((m) => m.role === 'assistant' && m.taskId !== undefined)) return null;
  const changed = blocks.some((m) => m.role === 'assistant' && m.parts.some((p) => p.kind === 'step' && p.toolCalls.some((c) => c.result?.ui?.kind === 'file')));
  return changed ? last.turnId : null;
}

/** Whether a picture can be looked at: a model for pictures is set, or the chosen model says it can see. */
export function canSendPictures(settings: Settings, model: ModelRef | undefined, lists: Record<string, { models: { id: string; supportsVision?: boolean }[] } | undefined>): boolean {
  if (settings.roles.vision !== undefined) return true;
  if (model === undefined) return false;
  const { providerId, modelId } = splitModelRef(model);
  return lists[providerId]?.models.some((m) => m.id === modelId && m.supportsVision === true) ?? false;
}
