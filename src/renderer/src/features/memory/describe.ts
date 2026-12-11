/**
 * What a suggestion would change, as plain lines: what comes in and what
 * goes out. The stored difference marks lines with "+" and "-" and carries
 * the file's own headings and bullet marks; an owner is shown the facts.
 */
export function changeLines(diff: string): { added: string[]; removed: string[] } {
  const added: string[] = [];
  const removed: string[] = [];
  for (const raw of diff.split('\n')) {
    const mark = raw.charAt(0);
    if (mark !== '+' && mark !== '-') continue;
    const text = raw
      .slice(1)
      .trim()
      .replace(/^[-*]\s+/, '');
    // A heading is where a fact is filed, not something to be remembered.
    if (text === '' || /^#{1,6}\s/.test(text)) continue;
    (mark === '+' ? added : removed).push(text);
  }
  return { added, removed };
}
