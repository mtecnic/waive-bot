import type { DoAgain } from '../../../../shared/backup';
import { againGroups, againText } from './copy';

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
