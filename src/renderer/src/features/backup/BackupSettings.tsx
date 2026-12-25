import { useEffect, useState } from 'react';
import { BACKUP_MIN_PASSWORD, backupPasswordLength } from '../../../../shared/backup';
import type { BackupContents, BackupMade, BackupSizes, BackupStatus, RestoredNote } from '../../../../shared/backup';
import { PRESET_COPY } from '../bots/botCopy';
import { AgainList } from './AgainList';
import { backupCopy, botFilesText, insideText, leftOutText, madeText, passwordProblem, placeHere, placeText } from './copy';
import { useBackupStatus } from './useBackupStatus';
import './backup.css';

const FAILED = 'That did not work. Please try again.';
const whenText = (iso: string): string => new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });

/** "Backup and moving": one locked file with everything, and getting it back. */
export function BackupSettings() {
  const status = useBackupStatus();
  return (
    <section aria-labelledby="settings-backup" data-testid="settings-backup">
      <h3 id="settings-backup">{backupCopy.title}</h3>
      <p className="muted">{backupCopy.intro}</p>
      <MakeBackup status={status} />
      <RestoreBackup status={status} />
      <LastRestore />
    </section>
  );
}

function Progress({ status, label }: { status: BackupStatus; label: string }) {
  const known = status.totalBytes > 0;
  return (
    <div className="row" data-testid="backup-progress">
      <span>{label}</span>
      <progress aria-label={label} {...(known ? { max: status.totalBytes, value: Math.min(status.doneBytes, status.totalBytes) } : {})} />
      {(status.phase === 'making' || status.phase === 'opening') && (
        <button type="button" data-testid="backup-cancel" onClick={() => void window.waivebot.backup.cancel().catch(() => undefined)}>
          {backupCopy.cancel}
        </button>
      )}
    </div>
  );
}

function MakeBackup({ status }: { status: BackupStatus | null }) {
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [botFiles, setBotFiles] = useState(false);
  const [sizes, setSizes] = useState<BackupSizes | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [made, setMade] = useState<BackupMade | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const making = status?.phase === 'making';
  const idle = status?.phase === 'idle' && !waiting;

  useEffect(() => {
    if (!botFiles) return;
    let alive = true;
    window.waivebot.backup.sizes().then(
      (found) => {
        if (alive) setSizes(found);
      },
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, [botFiles]);

  const problem = passwordProblem(password, again);
  const ready = problem === null && backupPasswordLength(password) >= BACKUP_MIN_PASSWORD && again !== '';

  const make = async (): Promise<void> => {
    setWaiting(true);
    setMade(null);
    setMessage(null);
    try {
      const result = await window.waivebot.backup.make({ password, botFiles });
      if (result.ok) {
        setMade(result.made);
        // Not kept any longer than it is needed, here either.
        setPassword('');
        setAgain('');
      } else setMessage(result.message);
    } catch {
      setMessage(FAILED);
    } finally {
      setWaiting(false);
    }
  };

  const left = made === null ? null : leftOutText(made);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (ready && idle) void make();
      }}
    >
      <h4>{backupCopy.makeTitle}</h4>
      <p className="muted">{backupCopy.passwordHint}</p>
      <div className="row">
        <label className="backup-field">
          {backupCopy.password}
          <input type="password" autoComplete="new-password" spellCheck={false} data-testid="backup-password" value={password} disabled={!idle} onChange={(e) => setPassword(e.target.value)} />
        </label>
        <label className="backup-field">
          {backupCopy.passwordAgain}
          <input type="password" autoComplete="new-password" spellCheck={false} data-testid="backup-password-again" value={again} disabled={!idle} onChange={(e) => setAgain(e.target.value)} />
        </label>
      </div>
      {problem !== null && (
        <p role="status" data-testid="backup-password-problem">
          {problem}
        </p>
      )}
      <label className="row">
        <input type="checkbox" data-testid="backup-bot-files" checked={botFiles} disabled={!idle} onChange={(e) => setBotFiles(e.target.checked)} />
        {backupCopy.botFiles}
      </label>
      {botFiles && (
        <p className="muted" data-testid="backup-bot-files-size">
          {botFilesText(sizes)}
        </p>
      )}
      <div className="row">
        <button type="submit" data-testid="backup-make" disabled={!ready || !idle}>
          {backupCopy.make}
        </button>
      </div>
      {making && <Progress status={status} label={backupCopy.making} />}
      {message !== null && (
        <p role="status" data-testid="backup-message">
          {message}
        </p>
      )}
      {made !== null && (
        <div role="status" data-testid="backup-made">
          <p>{madeText(made)}</p>
          {left !== null && <p data-testid="backup-left-out">{left}</p>}
          <p className="muted">{backupCopy.notInside}</p>
        </div>
      )}
    </form>
  );
}

function RestoreBackup({ status }: { status: BackupStatus | null }) {
  const [password, setPassword] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(false);
  const idle = status?.phase === 'idle' && !waiting;
  const chosen = status?.chosen;
  const contents = status?.contents;

  const step = async (work: () => Promise<{ ok: true } | { ok: false; message: string }>): Promise<void> => {
    setWaiting(true);
    setMessage(null);
    try {
      const result = await work();
      if (!result.ok) setMessage(result.message);
      else setPassword('');
    } catch {
      setMessage(FAILED);
    } finally {
      setWaiting(false);
    }
  };

  return (
    <div>
      <h4>{backupCopy.restoreTitle}</h4>
      <p className="muted">{backupCopy.restoreHint}</p>
      <div className="row">
        <button type="button" data-testid="restore-choose" disabled={!idle} onClick={() => void step(() => window.waivebot.backup.choose())}>
          {chosen === undefined ? backupCopy.choose : backupCopy.chooseOther}
        </button>
        {chosen !== undefined && <span data-testid="restore-chosen">{chosen.name}</span>}
        {chosen !== undefined && (
          <button type="button" data-testid="restore-discard" disabled={!idle} onClick={() => void window.waivebot.backup.discard().catch(() => undefined)}>
            {backupCopy.discard}
          </button>
        )}
      </div>
      {chosen !== undefined && contents === undefined && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (idle && password !== '') void step(() => window.waivebot.backup.open({ password }));
          }}
        >
          <label className="backup-field">
            {backupCopy.restorePassword}
            <input type="password" autoComplete="off" spellCheck={false} data-testid="restore-password" value={password} disabled={!idle} onChange={(e) => setPassword(e.target.value)} />
          </label>
          <div className="row">
            <button type="submit" data-testid="restore-open" disabled={!idle || password === ''}>
              {backupCopy.open}
            </button>
          </div>
        </form>
      )}
      {status !== null && status.phase === 'opening' && <Progress status={status} label={backupCopy.opening} />}
      {message !== null && (
        <p role="status" data-testid="restore-message">
          {message}
        </p>
      )}
      {contents !== undefined && <Contents key={contents.id} contents={contents} status={status} idle={idle} apply={(accept) => void step(() => window.waivebot.backup.apply({ id: contents.id, accept }))} />}
    </div>
  );
}

function Contents({ contents, status, idle, apply }: { contents: BackupContents; status: BackupStatus | null; idle: boolean; apply(accept: string[]): void }) {
  const [accepted, setAccepted] = useState<ReadonlySet<string>>(() => new Set(contents.places.filter((place) => place.here !== undefined).map((place) => place.id)));
  const toggle = (id: string, on: boolean): void => {
    const next = new Set(accepted);
    if (on) next.add(id);
    else next.delete(id);
    setAccepted(next);
  };
  return (
    <div data-testid="restore-contents">
      <h4>{backupCopy.insideTitle}</h4>
      <p data-testid="restore-inside">{insideText(contents, whenText(contents.madeAt))}</p>
      <ul data-testid="restore-bots">
        {contents.bots.map((bot, index) => (
          <li key={index}>{bot.acts ? <strong>{`${bot.name}: ${PRESET_COPY[bot.level].label}`}</strong> : `${bot.name}: ${PRESET_COPY[bot.level].label}`}</li>
        ))}
      </ul>
      {!contents.secretsKept && <p data-testid="restore-no-secrets">{backupCopy.noSecrets}</p>}
      {contents.places.length > 0 && (
        <fieldset data-testid="restore-places">
          <legend>{backupCopy.placesTitle}</legend>
          <p className="muted">{backupCopy.placesHint}</p>
          {contents.places.map((place) => (
            <label key={place.id} className="row">
              <input type="checkbox" data-testid={`restore-place-${place.id}`} checked={accepted.has(place.id)} disabled={!idle || place.here === undefined} onChange={(e) => toggle(place.id, e.target.checked)} />
              <span>
                <strong>{placeText(place)}</strong>: <span className="muted">{placeHere(place)}</span>
              </span>
            </label>
          ))}
        </fieldset>
      )}
      {contents.again.length > 0 && (
        <>
          <p>{backupCopy.againTitle}</p>
          <AgainList items={contents.again} testId="restore-again" />
        </>
      )}
      <p>{backupCopy.replaceHint}</p>
      <div className="row">
        <button type="button" className="primary" data-testid="restore-apply" disabled={!idle} onClick={() => apply([...accepted])}>
          {backupCopy.replace}
        </button>
        {status?.phase === 'restoring' && <span role="status">{backupCopy.restoring}</span>}
        {status?.phase === 'restarting' && (
          <span role="status" data-testid="restore-restarting">
            {backupCopy.restarting}
          </span>
        )}
      </div>
    </div>
  );
}

/** Stays after the bar at the top was put away, so the list can be gone through in peace. */
function LastRestore() {
  const [note, setNote] = useState<RestoredNote | null>(null);
  useEffect(() => {
    let alive = true;
    window.waivebot.backup.restored().then(
      (found) => {
        if (alive) setNote(found);
      },
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, []);
  if (note === null || (note.outcome !== 'done' && note.before === undefined)) return null;
  return (
    <details data-testid="last-restore">
      <summary>{backupCopy.lastTitle}</summary>
      {note.before !== undefined && (
        <p>
          {note.outcome === 'done' ? backupCopy.keptIn : backupCopy.noticeCutOff} <span className="mono" data-testid="last-restore-before">{note.before}</span>
        </p>
      )}
      <AgainList items={note.again} testId="last-restore-again" />
    </details>
  );
}
