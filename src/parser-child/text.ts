/** Wraps a file's text in a code fence that nothing inside it can close early. */
export function fenced(text: string, language: string): string {
  let longest = 2;
  for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  const fence = '`'.repeat(longest + 1);
  return `${fence}${language}\n${text.replace(/\n+$/, '')}\n${fence}`;
}

/** The label of a fence: the file's own extension when it is a plain word. */
export function fenceLanguage(name: string, fallback: string): string {
  const match = /\.([A-Za-z0-9]{1,10})$/.exec(name.trim());
  return match?.[1]?.toLowerCase() ?? fallback;
}
