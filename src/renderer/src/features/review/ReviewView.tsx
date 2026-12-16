import { useCallback, useEffect, useMemo, useState } from 'react';
import type { UndoTaskResult } from '../../../../shared/files';
import type { ReviewApplyReport, ReviewAvailability, ReviewDetail, ReviewFile } from '../../../../shared/review';
import { EmptyHint } from '../../shell/EmptyHint';
import { useAppStore } from '../../state/appStore';
import { describeUndo } from '../files/describe';
import { parsePatch } from './parsePatch';
import type { Choice, Choices } from './reviewModel';
import { applyLabel, canDecide, CHANGE_LABELS, choose, chooseAll, countChoices, decisionsFor, describeReport, plainSkipReason, pruneChoices, sizeLabel, stateLabel } from './reviewModel';
import './review.css';

/**
 * The "Changes to review" page: what a bot changed in a separate copy of
 * its folder, file by file, with accept and reject. Nothing lands in the
 * owner's folder without a yes here.
 *
 * Everything a review holds is text a bot wrote or took from a file: file
 * names, the title, every line of a diff. It is all shown as plain text.
 * A click sends a review's id and "this path: yes or no", and nothing else.
 */
export function ReviewView() {
  const reviews = useAppStore((s) => s.reviews);
  const refreshReviews = useAppStore((s) => s.refreshReviews);
  const [availability, setAvailability] = useState<ReviewAvailability | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<ReviewDetail | null>(null);
  const [choices, setChoices] = useState<Choices>({});
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [report, setReport] = useState<ReviewApplyReport | null>(null);
  const [undone, setUndone] = useState<UndoTaskResult | 'failed' | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  useEffect(() => {
    let live = true;
    void refreshReviews();
    window.waivebot.review.status().then(
      (status) => {
        if (live) setAvailability(status);
      },
      () => {
        if (live) setAvailability({ git: false, reason: 'Reviews could not be checked right now.' });
      },
    );
    return () => {
      live = false;
    };
  }, [refreshReviews]);

  // The review that is open: the one picked, else the newest.
  const openId = selected !== null && reviews.some((r) => r.id === selected) ? selected : (reviews[0]?.id ?? null);
  const openStamp = reviews.find((r) => r.id === openId)?.updatedAt ?? '';

  useEffect(() => {
    let live = true;
    if (openId === null) {
      setDetail(null);
      return;
    }
    window.waivebot.review.read(openId).then(
      (found) => {
        if (!live) return;
        setDetail(found);
        setChoices((current) => (found === null ? {} : pruneChoices(current, found)));
      },
      () => {
        if (live) setDetail(null);
      },
    );
    return () => {
      live = false;
    };
    // Read again whenever the list says this review changed.
  }, [openId, openStamp]);

  const pick = (id: string): void => {
    setSelected(id);
    setChoices({});
    setNotice(null);
    setConfirmDiscard(false);
  };

  const counts = useMemo(() => (detail === null ? { accept: 0, reject: 0, open: 0 } : countChoices(detail, choices)), [detail, choices]);

  const apply = useCallback(async () => {
    if (detail === null) return;
    const decisions = decisionsFor(detail, choices);
    if (decisions.length === 0) return;
    setBusy(true);
    setNotice(null);
    setUndone(null);
    try {
      setReport(await window.waivebot.review.decide(detail.id, decisions));
      setChoices({});
    } catch {
      setNotice('The changes could not be applied. Nothing more was written. Please try again.');
    } finally {
      setBusy(false);
      void refreshReviews();
    }
  }, [detail, choices, refreshReviews]);

  const discard = async (): Promise<void> => {
    if (detail === null) return;
    setBusy(true);
    try {
      await window.waivebot.review.discard(detail.id);
      setNotice('The bot\'s copy was thrown away. Your folder was not touched.');
    } catch {
      setNotice('The review could not be thrown away. Please try again.');
    } finally {
      setBusy(false);
      setConfirmDiscard(false);
      void refreshReviews();
    }
  };

  const undo = async (taskId: string): Promise<void> => {
    setBusy(true);
    try {
      setUndone(await window.waivebot.files.undoTask(taskId));
    } catch {
      setUndone('failed');
    } finally {
      setBusy(false);
    }
  };

  const reportView = report === null ? null : describeReport(report);

  return (
    <section className="feature-view" data-testid="review-view">
      <h2>Changes to review</h2>
      {availability !== null && !availability.git && (
        <p className="muted" data-testid="review-unavailable">
          {availability.reason ?? 'Reviewing a bot\'s changes before they land in your folder is not available on this computer.'}
        </p>
      )}

      {reportView !== null && report !== null && (
        <div className="review-report" role="status" data-testid="review-report">
          <span>{reportView.headline}</span>
          {/* By name, so the owner can check the outcome against what was chosen. */}
          {report.applied.length > 0 && (
            <span data-testid="review-report-applied">
              Changed in your folder: <span className="review-path">{report.applied.join(', ')}</span>
            </span>
          )}
          {report.rejected.length > 0 && (
            <span data-testid="review-report-rejected">
              Left out: <span className="review-path">{report.rejected.join(', ')}</span>
            </span>
          )}
          {reportView.skipped.length > 0 && (
            <ul>
              {reportView.skipped.map((s) => (
                <li key={s.path}>
                  <span className="review-path">{s.path}</span>: {s.reason}
                </li>
              ))}
            </ul>
          )}
          {undone !== null && (
            <span data-testid="review-undo-result">{undone === 'failed' ? 'The changes could not be undone. Please try again.' : describeUndo(undone)}</span>
          )}
          <div className="review-actions">
            {reportView.canUndo && report.undoTaskId !== undefined && undone === null && (
              <button type="button" data-testid="review-undo" disabled={busy} onClick={() => void undo(report.undoTaskId ?? '')}>
                Undo: put my folder back as it was
              </button>
            )}
            <button type="button" className="ghost" data-testid="review-report-close" onClick={() => setReport(null)}>
              Close
            </button>
          </div>
        </div>
      )}
      {notice !== null && (
        <p className="review-skip" role="status" data-testid="review-notice">
          {notice}
        </p>
      )}

      {reviews.length === 0 ? (
        <EmptyHint icon="review">
          <p className="muted" data-testid="review-empty">
            No changes are waiting. When a bot that has &quot;Review its changes first&quot; switched on changes files, they show up here before they touch your folder.
          </p>
        </EmptyHint>
      ) : (
        <div className="review-layout">
          <ul className="review-list" aria-label="Waiting reviews">
            {reviews.map((review) => (
              <li key={review.id}>
                <button type="button" className="review-item" data-testid="review-item" aria-current={review.id === openId} onClick={() => pick(review.id)}>
                  <span className="review-item-title">{review.title === '' ? 'Changes from a bot' : review.title}</span>
                  <span className="muted">
                    {review.botName} · {review.files} file{review.files === 1 ? '' : 's'}
                    {review.pending < review.files ? `, ${review.pending} still open` : ''}
                  </span>
                  <span className="muted">{formatWhen(review.updatedAt)}</span>
                </button>
              </li>
            ))}
          </ul>

          {detail !== null && detail.id === openId && (
            <div className="review-detail" data-testid="review-detail">
              <h3>{detail.title === '' ? 'Changes from a bot' : detail.title}</h3>
              <p className="review-safe" data-testid="review-safe">
                <strong>Nothing here has touched your folder yet.</strong> {detail.botName} worked in a separate copy of <span className="review-path">{detail.folder}</span>. Say yes or no to each file, then press Apply. Only the files you accept are changed.
              </p>
              <div className="review-actions">
                <button type="button" data-testid="review-accept-all" disabled={busy} onClick={() => setChoices(chooseAll(detail, 'accept'))}>
                  Accept all
                </button>
                <button type="button" data-testid="review-reject-all" disabled={busy} onClick={() => setChoices(chooseAll(detail, 'reject'))}>
                  Reject all
                </button>
                <button type="button" className="primary" data-testid="review-apply" disabled={busy || counts.accept + counts.reject === 0} onClick={() => void apply()}>
                  {busy ? 'Working…' : applyLabel(counts)}
                </button>
                {confirmDiscard ? (
                  <>
                    <button type="button" className="danger" data-testid="review-discard-confirm" disabled={busy} onClick={() => void discard()}>
                      Yes, throw the bot&apos;s copy away
                    </button>
                    <button type="button" className="ghost" onClick={() => setConfirmDiscard(false)}>
                      Keep it
                    </button>
                  </>
                ) : (
                  <button type="button" className="ghost" data-testid="review-discard" disabled={busy} onClick={() => setConfirmDiscard(true)}>
                    Throw all of it away
                  </button>
                )}
              </div>
              {counts.open > 0 && counts.accept + counts.reject > 0 && (
                <p className="muted">
                  {counts.open} file{counts.open === 1 ? ' has' : 's have'} no answer yet and will stay here.
                </p>
              )}
              <ul className="review-files">
                {detail.fileList.map((file) => (
                  <FileRow key={file.path} file={file} choice={choices[file.path]} busy={busy} onChoose={(choice) => setChoices((current) => choose(current, file.path, choice))} />
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function formatWhen(iso: string): string {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? '' : at.toLocaleString();
}

function FileRow({ file, choice, busy, onChoose }: { file: ReviewFile; choice: Choice | undefined; busy: boolean; onChoose(choice: Choice): void }) {
  const [open, setOpen] = useState(false);
  const decidable = canDecide(file);
  return (
    <li className="review-file" data-testid="review-file" data-path={file.path} data-state={file.state} data-choice={choice ?? ''}>
      <div className="review-file-head">
        <span className="review-path">{file.path}</span>
        <span className="muted">
          {CHANGE_LABELS[file.change]} · {sizeLabel(file)}
        </span>
      </div>
      <div className="review-file-actions">
        {decidable && (
          <>
            <button type="button" data-testid="review-accept" aria-pressed={choice === 'accept'} disabled={busy} onClick={() => onChoose('accept')}>
              Accept
            </button>
            <button type="button" data-testid="review-reject" aria-pressed={choice === 'reject'} disabled={busy} onClick={() => onChoose('reject')}>
              Reject
            </button>
          </>
        )}
        <span className="muted" data-testid="review-file-state">
          {stateLabel(file, choice)}
        </span>
        {!file.binary && file.diff !== '' && (
          <button type="button" className="ghost" data-testid="review-show-diff" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? 'Hide the changes' : 'Show the changes'}
          </button>
        )}
      </div>
      {file.state === 'skipped' && file.skipReason !== undefined && choice === undefined && <p className="review-skip">{plainSkipReason(file.skipReason)}</p>}
      {file.binary && <p className="muted">This is not a text file, so there is nothing to show line by line. You can still accept or reject it as a whole.</p>}
      {open && <DiffView file={file} />}
    </li>
  );
}

/** A file's changed lines. Every line is put on the page as text. */
function DiffView({ file }: { file: ReviewFile }) {
  const parsed = useMemo(() => parsePatch(file.diff), [file.diff]);
  return (
    <>
      <div className="review-diff" data-testid="review-diff" role="group" aria-label={`Changes in ${file.path}`}>
        {parsed.lines.map((line, i) =>
          line.kind === 'hunk' || line.kind === 'note' ? (
            <div key={i} className="review-line" data-kind={line.kind}>
              {line.text}
            </div>
          ) : (
            <div key={i} className="review-line" data-kind={line.kind}>
              <span className="review-line-no">{line.kind === 'add' ? '' : line.oldNo}</span>
              <span className="review-line-no">{line.kind === 'del' ? '' : line.newNo}</span>
              <span aria-hidden="true">{line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '}</span>
              <span>
                <span className="review-sr">{line.kind === 'add' ? 'Added: ' : line.kind === 'del' ? 'Removed: ' : ''}</span>
                {line.text}
              </span>
            </div>
          ),
        )}
      </div>
      {(file.diffTruncated || parsed.cut) && <p className="muted">Only the beginning of this change is shown. Accepting the file brings over the whole change.</p>}
    </>
  );
}
