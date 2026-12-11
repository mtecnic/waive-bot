import { MAX_REVIEW_DECISIONS } from '../../../../shared/review';
import type { ReviewApplyReport, ReviewAvailability, ReviewDecision, ReviewDetail, ReviewFile } from '../../../../shared/review';

/**
 * What the review page keeps between clicks, and the words it uses. Kept
 * apart from the page so it can be tested without a window.
 *
 * The page's only say is a list of "this path: yes" and "this path: no".
 * It is built here from what the owner clicked, never from anything a diff
 * or a file name contains.
 */
export type Choice = 'accept' | 'reject';
export type Choices = Readonly<Record<string, Choice>>;

/** A file the owner can still answer for. One that has landed is done; taking it back is Undo. */
export const canDecide = (file: ReviewFile): boolean => file.state !== 'applied';

/** Clicking the choice a file already has takes it back. */
export function choose(choices: Choices, path: string, choice: Choice): Choices {
  const next: Record<string, Choice> = { ...choices };
  if (next[path] === choice) delete next[path];
  else next[path] = choice;
  return next;
}

export function chooseAll(detail: ReviewDetail, choice: Choice): Choices {
  const next: Record<string, Choice> = {};
  for (const file of detail.fileList) if (canDecide(file)) next[file.path] = choice;
  return next;
}

/** Choices for files that are no longer in the review, or have landed since, are dropped when the review is read again. */
export function pruneChoices(choices: Choices, detail: ReviewDetail): Choices {
  const open = new Set(detail.fileList.filter(canDecide).map((file) => file.path));
  const next: Record<string, Choice> = {};
  for (const [path, choice] of Object.entries(choices)) if (open.has(path)) next[path] = choice;
  return next;
}

/** What is sent when the owner presses Apply: only files of this review that were answered, each once. */
export function decisionsFor(detail: ReviewDetail, choices: Choices): ReviewDecision[] {
  const out: ReviewDecision[] = [];
  for (const file of detail.fileList) {
    const choice = Object.prototype.hasOwnProperty.call(choices, file.path) ? choices[file.path] : undefined;
    if (choice === undefined || !canDecide(file)) continue;
    out.push({ path: file.path, accept: choice === 'accept' });
    if (out.length >= MAX_REVIEW_DECISIONS) break;
  }
  return out;
}

export function countChoices(detail: ReviewDetail, choices: Choices): { accept: number; reject: number; open: number } {
  const decisions = decisionsFor(detail, choices);
  const accept = decisions.filter((d) => d.accept).length;
  return { accept, reject: decisions.length - accept, open: detail.fileList.filter(canDecide).length - decisions.length };
}

const files = (n: number): string => `${n} file${n === 1 ? '' : 's'}`;

export function applyLabel(counts: { accept: number; reject: number }): string {
  if (counts.accept === 0 && counts.reject === 0) return 'Apply';
  if (counts.reject === 0) return `Apply ${files(counts.accept)} to my folder`;
  if (counts.accept === 0) return `Leave out ${files(counts.reject)}`;
  return `Apply ${files(counts.accept)}, leave out ${counts.reject}`;
}

export const CHANGE_LABELS: Readonly<Record<ReviewFile['change'], string>> = { added: 'New file', modified: 'Changed', deleted: 'Would be deleted', renamed: 'Renamed' };

export function stateLabel(file: ReviewFile, choice: Choice | undefined): string {
  if (file.state === 'applied') return 'In your folder now';
  if (choice === 'accept') return 'Will be applied';
  if (choice === 'reject') return 'Will be left out';
  if (file.state === 'rejected') return 'Left out';
  if (file.state === 'skipped') return 'Could not be applied';
  return 'Waiting for your answer';
}

export function sizeLabel(file: ReviewFile): string {
  if (file.binary) return 'Not a text file';
  const parts: string[] = [];
  if (file.additions > 0) parts.push(`${file.additions} line${file.additions === 1 ? '' : 's'} added`);
  if (file.deletions > 0) parts.push(`${file.deletions} removed`);
  return parts.length === 0 ? 'No lines changed' : parts.join(', ');
}

/**
 * Why a file did not land, for somebody who has never used git. The
 * service passes on the first line of what git said; the usual ones are
 * put in plain words here and anything else is shown as it came.
 */
export function plainSkipReason(reason: string): string {
  const text = reason.trim();
  if (/already exists in working directory/i.test(text)) return 'A file with this name is already in your folder. Move or rename yours, then try again.';
  if (/patch failed|patch does not apply|does not match index|while searching for/i.test(text)) return 'This file has changed in your folder since the bot started, so the change no longer fits. Your version was kept. Ask the bot to make the change again: it will start from your version.';
  if (/No such file or directory|does not exist in/i.test(text)) return 'This file is no longer in your folder, so the change has nothing to go on. Ask the bot again if you still want it.';
  if (/beyond a symbolic link|invalid path/i.test(text)) return 'This path leads outside the folder, so nothing was written.';
  if (/Permission denied|cannot open|unable to (write|create)/i.test(text)) return 'The file could not be written. It may be open in another program.';
  if (/cannot apply binary patch|without full index/i.test(text)) return 'This file is not text and could not be brought over as it is.';
  if (text === '' || text === 'did not apply') return 'The change could not be applied.';
  return text;
}

export interface ReportView {
  headline: string;
  skipped: { path: string; reason: string }[];
  canUndo: boolean;
}

export function describeReport(report: ReviewApplyReport): ReportView {
  const parts: string[] = [];
  if (report.applied.length > 0) parts.push(`${files(report.applied.length)} ${report.applied.length === 1 ? 'was' : 'were'} changed in your folder.`);
  if (report.rejected.length > 0) parts.push(`${files(report.rejected.length)} ${report.rejected.length === 1 ? 'was' : 'were'} left out, as you chose.`);
  if (report.skipped.length > 0) parts.push(`${files(report.skipped.length)} could not be applied and ${report.skipped.length === 1 ? 'is' : 'are'} unchanged in your folder.`);
  if (parts.length === 0) parts.push('Nothing was changed.');
  return {
    headline: parts.join(' '),
    skipped: report.skipped.map((s) => ({ path: s.path, reason: plainSkipReason(s.reason) })),
    canUndo: report.applied.length > 0 && report.undoTaskId !== undefined,
  };
}

/**
 * What the line under the switch says, and whether it is a warning. Kept
 * apart from the component so the wording can be tested without a page.
 *
 * The switch asks about this bot's own folder, not only about the computer:
 * for an ordinary folder (no version history made with Git) switching it on
 * would leave the bot able only to read, and the owner would find out in
 * the middle of a conversation. So that is said here, before saving.
 */
export function reviewToggleNote(availability: ReviewAvailability | null, on: boolean): { text: string; warn: boolean } {
  const general =
    'The bot then works in a separate copy of its folder, and nothing lands in the folder until you accept it. This needs the folder to have a version history made with Git. If a copy cannot be made, the bot can only read: it never writes to the real folder instead.';
  if (availability === null) return { text: general, warn: false };
  if (!availability.git) {
    return { text: `${availability.reason ?? 'Git was not found on this computer.'}${on ? ' While this stays on, the bot can only read. Switch it off to let the bot write again.' : ''}`, warn: on };
  }
  const folder = availability.folder;
  if (folder !== undefined && !folder.ok) {
    const why = folder.reason ?? 'This bot\'s folder is not set up for reviewing changes.';
    return {
      text: on
        ? `${why} While this stays on, the bot can only read. Switch it off to let the bot write again, or set the folder up with Git.`
        : `${why} Until it is, switching this on means the bot can only read.`,
      warn: true,
    };
  }
  if (folder?.ok === true) return { text: 'This bot\'s folder is ready for this. The bot works in a separate copy, and nothing lands in the folder until you accept it.', warn: false };
  return { text: general, warn: false };
}
