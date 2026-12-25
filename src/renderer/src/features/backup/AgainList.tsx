import type { DoAgain } from '../../../../shared/backup';
import { againText } from './copy';

/** What is left for the owner to do after moving, one line each. */
export function AgainList({ items, testId }: { items: readonly DoAgain[]; testId: string }) {
  if (items.length === 0) return null;
  return (
    <ul className="muted" data-testid={testId}>
      {items.map((item) => {
        const { text, names } = againText(item);
        return (
          <li key={item.what} data-what={item.what}>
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
      })}
    </ul>
  );
}
