import type { DoAgain, RestoredNote } from '../../../../shared/backup';
import { againGroups, againText, backupCopy } from './copy';

/** What is left for the owner to do after moving, one line each, in a few groups. */
export function AgainList({ items, testId }: { items: readonly DoAgain[]; testId: string }) {
  if (items.length === 0) return null;
  return (
    <div className="backup-again" data-testid={testId}>
      {againGroups(items).map((group) => (
        <div key={group.title}>
          <p>
            <strong>{group.title}</strong>
          </p>
          <ul className="muted">
            {group.items.map((item) => (
              <Item key={item.what} item={item} />
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

/** After a restore that was put back: where the files it had brought for the bots are. */
export function PutBackFiles({ note }: { note: RestoredNote }) {
  if (note.files === undefined) return null;
  return (
    <div data-testid="put-back-files">
      <p>{backupCopy.putBackFiles}</p>
      <ul>
        {note.files.map((path) => (
          <li key={path} className="mono">
            {path}
          </li>
        ))}
      </ul>
    </div>
  );
}

function Item({ item }: { item: DoAgain }) {
  const { text, names } = againText(item);
  return (
    <li data-what={item.what}>
      {text}
      {names.length > 0 && (
        <ul>
          {names.map((name, index) => (
            <li key={index}>
              <bdi>{name}</bdi>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}
