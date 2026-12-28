import { TOOL_COPY } from './statusCopy';

/**
 * What the app itself says to the owner about a command: its own words, set apart from everything the command
 * printed. Only here does the app name something to run as administrator, never in what a bot writes.
 */
export function AppNote({ note }: { note: { text: string; line?: string | undefined } }) {
  return (
    <div className="tool-app-note" role="note" data-testid="tool-app-note">
      <strong>{TOOL_COPY.fromTheApp}</strong>
      <span>{note.text}</span>
      {note.line !== undefined && <pre className="tool-args">{note.line}</pre>}
    </div>
  );
}
