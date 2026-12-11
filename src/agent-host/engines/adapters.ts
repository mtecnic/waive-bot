import { ENGINE_LABELS } from '../../shared/engines';
import type { EngineId, EngineMode } from '../../shared/engines';

/**
 * What the app knows about each of the owner's coding programs: what it is
 * called on disk, how it is asked for its version, how one task is handed to
 * it without a terminal, and how its answer is read. Data and pure functions
 * only; nothing here starts anything.
 *
 * NOT RUN AGAINST THE REAL PROGRAMS. Every command line and every output
 * shape below was taken from each maker's public documentation and has only
 * ever been exercised against the stand-in scripts in test/fixtures/engines.
 * A real program may have changed a flag or a field since. That is why the
 * readers are tolerant (an unknown shape falls back to the plain text that
 * was printed) and why the page says the same thing to the owner.
 *
 * What is deliberately absent: any flag that switches off a program's own
 * permission questions or its own sandbox. Without a terminal some of these
 * programs then decline to change files unless the owner allowed that in the
 * program's own settings. That is the intended outcome: the program's rules
 * are its maker's and the owner's, never this app's to loosen.
 *
 * Nothing here names a sign-in address, a client id or a token of another
 * product: the program is started as installed and signs itself in from the
 * owner's own home folder.
 */
export interface EngineInvocation {
  args: string[];
  /** The task on standard input, where the program reads it from there. */
  stdin?: string;
}

export interface EngineOutput {
  text: string;
  /** What the program itself said about cost or usage. Its claim, shown as such. */
  costNote?: string;
  /** The program said, in its own output, that the run failed. */
  failed?: boolean;
}

export interface EngineAdapter {
  id: EngineId;
  displayName: string;
  /** The file names looked for on PATH, in order. */
  programNames: readonly string[];
  versionArgs: readonly string[];
  modes: readonly EngineMode[];
  /** The documented arguments for one task without a terminal, and nothing else. */
  headlessArgs(task: string): string[];
  /** The arguments that start the maker's own program as an ACP agent on its standard streams; null when it has no such mode. */
  acpArgs: readonly string[] | null;
  /** One task, no terminal, the program's own permission checks left as its maker ships them. */
  headless(task: string, extraArgs: readonly string[]): EngineInvocation;
  /** As `acpArgs`, with the owner's extra options; undefined when the program has no such mode. */
  acp?(extraArgs: readonly string[]): EngineInvocation;
  /** The answer and, where the program states one, what it says the run cost, from what it printed. Never throws. */
  readOutput(stdout: string): EngineOutput;
  /** A short line worth showing while the program works, from one line it printed; null for a line that says nothing to a person. */
  progress(line: string): string | null;
}

/** Terminal colour and cursor sequences, then every other control character but tab and newline. */
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/**
 * What a program printed, as plain text: no escape sequences (a program's
 * output must not be able to repaint whatever later displays it) and no
 * control characters.
 */
export function plainText(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(ANSI, '').replace(CONTROL, '');
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
const num = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined);

/** A line can be megabytes of somebody else's output: only lines that could be one JSON object are parsed at all. */
const MAX_JSON_LINE_CHARS = 4_000_000;

function jsonLine(line: string): Json | null {
  const trimmed = line.trim();
  if (trimmed.length < 2 || trimmed.length > MAX_JSON_LINE_CHARS || !trimmed.startsWith('{')) return null;
  try {
    const value: unknown = JSON.parse(trimmed);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

function jsonLines(stdout: string): Json[] {
  const out: Json[] = [];
  for (const line of stdout.split('\n')) {
    const value = jsonLine(line);
    if (value !== null) out.push(value);
  }
  return out;
}

/** The text parts of a message whose content is a list of typed blocks. */
function textBlocks(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (isObject(block) && block['type'] === 'text') {
      const text = str(block['text']);
      if (text !== undefined && text !== '') parts.push(text);
    }
  }
  return parts.join('\n');
}

const money = (usd: number): string => (usd < 0.01 ? usd.toFixed(4) : usd.toFixed(2));
const count = (n: number): string => Math.round(n).toLocaleString('en-US');

// ---------------------------------------------------------------------------
// Claude Code: `claude -p <task> --output-format stream-json --verbose`
// One JSON object per line; the last one of type "result" carries the answer.
// ---------------------------------------------------------------------------

function claudeAssistantText(event: Json): string {
  if (event['type'] !== 'assistant') return '';
  const message = event['message'];
  return isObject(message) ? textBlocks(message['content']) : '';
}

function readClaude(stdout: string): EngineOutput {
  const events = jsonLines(stdout);
  let result: Json | undefined;
  for (const event of events) if (event['type'] === 'result') result = event;
  if (result !== undefined) {
    const subtype = str(result['subtype']) ?? '';
    const failed = result['is_error'] === true || (subtype !== '' && subtype !== 'success');
    const answer = str(result['result']) ?? '';
    const text = answer !== '' ? answer : failed ? `The program ended without an answer${subtype !== '' ? ` (${subtype.slice(0, 80)})` : ''}.` : '';
    const cost = num(result['total_cost_usd']);
    const turns = num(result['num_turns']);
    const notes: string[] = [];
    if (cost !== undefined) notes.push(`about $${money(cost)}`);
    if (turns !== undefined) notes.push(`${count(turns)} step${Math.round(turns) === 1 ? '' : 's'}`);
    return { text: plainText(text), ...(notes.length > 0 ? { costNote: `The program reports ${notes.join(', ')} for this run.` } : {}), ...(failed ? { failed: true } : {}) };
  }
  // No result line: it was stopped early, or this version prints something else. Keep what it said last.
  let last = '';
  for (const event of events) {
    const text = claudeAssistantText(event);
    if (text !== '') last = text;
  }
  if (last !== '') return { text: plainText(last) };
  return { text: plainText(events.length === 0 ? stdout : '').trim() };
}

// ---------------------------------------------------------------------------
// Codex CLI: `codex exec --json <task>`
// One JSON event per line: `item.completed` with an `agent_message` item for
// what it says, `turn.completed` with the turn's usage.
// ---------------------------------------------------------------------------

function codexMessage(event: Json): string {
  const type = str(event['type']);
  if (type === 'item.completed') {
    const item = event['item'];
    if (isObject(item) && (item['type'] === 'agent_message' || item['item_type'] === 'assistant_message')) return str(item['text']) ?? '';
    return '';
  }
  // An earlier documented shape wrapped each event in `msg`.
  const msg = event['msg'];
  if (isObject(msg) && msg['type'] === 'agent_message') return str(msg['message']) ?? '';
  return '';
}

function codexError(event: Json): string {
  const type = str(event['type']);
  if (type === 'error') return str(event['message']) ?? 'The program reported an error.';
  if (type === 'turn.failed') {
    const error = event['error'];
    return (isObject(error) ? str(error['message']) : undefined) ?? 'The program reported that the turn failed.';
  }
  return '';
}

function readCodex(stdout: string): EngineOutput {
  const events = jsonLines(stdout);
  if (events.length === 0) return { text: plainText(stdout).trim() };
  const messages: string[] = [];
  let error = '';
  let usage: Json | undefined;
  for (const event of events) {
    const message = codexMessage(event);
    if (message !== '') messages.push(message);
    const problem = codexError(event);
    if (problem !== '') error = problem;
    if (event['type'] === 'turn.completed' && isObject(event['usage'])) usage = event['usage'];
  }
  const input = usage !== undefined ? num(usage['input_tokens']) : undefined;
  const output = usage !== undefined ? num(usage['output_tokens']) : undefined;
  const costNote = input !== undefined || output !== undefined ? `The program reports ${count(input ?? 0)} tokens read and ${count(output ?? 0)} written for this run.` : undefined;
  const text = messages.length > 0 ? messages.join('\n\n') : error;
  return { text: plainText(text), ...(costNote !== undefined ? { costNote } : {}), ...(error !== '' ? { failed: true } : {}) };
}

// ---------------------------------------------------------------------------
// GitHub Copilot CLI: `copilot -p <task>`; plain text.
// ---------------------------------------------------------------------------

const readCopilot = (stdout: string): EngineOutput => ({ text: plainText(stdout).trim() });

const MAX_PROGRESS_CHARS = 300;
const shortLine = (text: string): string | null => {
  const line = plainText(text).replace(/\s+/g, ' ').trim();
  return line === '' ? null : line.slice(0, MAX_PROGRESS_CHARS);
};

function adapter(
  id: EngineId,
  spec: {
    programNames: readonly string[];
    headlessArgs(task: string): string[];
    /** Where the owner's extra options go, so that the documented arguments keep their documented places. */
    place: 'before-task' | 'after';
    acpArgs: readonly string[] | null;
    readOutput(stdout: string): EngineOutput;
    progress(line: string): string | null;
  },
): EngineAdapter {
  const { acpArgs } = spec;
  return {
    id,
    displayName: ENGINE_LABELS[id],
    programNames: spec.programNames,
    versionArgs: ['--version'],
    modes: acpArgs === null ? ['headless'] : ['headless', 'acp'],
    headlessArgs: spec.headlessArgs,
    acpArgs,
    headless(task, extraArgs) {
      const base = spec.headlessArgs(task);
      if (spec.place === 'after') return { args: [...base, ...extraArgs] };
      // The task is the last documented argument; options come before it.
      return { args: [...base.slice(0, -1), ...extraArgs, ...base.slice(-1)] };
    },
    ...(acpArgs !== null ? { acp: (extraArgs: readonly string[]): EngineInvocation => ({ args: [...acpArgs, ...extraArgs] }) } : {}),
    readOutput(stdout) {
      try {
        return spec.readOutput(stdout);
      } catch {
        // A reader that trips over an unexpected shape must not lose the run: the text as printed is still an answer.
        return { text: plainText(stdout).trim() };
      }
    },
    progress(line) {
      try {
        return spec.progress(line);
      } catch {
        return null;
      }
    },
  };
}

export const ENGINE_ADAPTERS: Readonly<Record<EngineId, EngineAdapter>> = {
  'claude-code': adapter('claude-code', {
    programNames: ['claude'],
    headlessArgs: (task) => ['-p', task, '--output-format', 'stream-json', '--verbose'],
    place: 'after',
    // The maker's own program has no documented ACP mode; the bridges that exist are other people's programs, and only the owner's unmodified program is started here.
    acpArgs: null,
    readOutput: readClaude,
    progress: (line) => {
      const event = jsonLine(line);
      return event === null ? null : shortLine(claudeAssistantText(event));
    },
  }),
  codex: adapter('codex', {
    programNames: ['codex'],
    headlessArgs: (task) => ['exec', '--json', task],
    place: 'before-task',
    acpArgs: null,
    readOutput: readCodex,
    progress: (line) => {
      const event = jsonLine(line);
      return event === null ? null : shortLine(codexMessage(event));
    },
  }),
  copilot: adapter('copilot', {
    programNames: ['copilot'],
    headlessArgs: (task) => ['-p', task],
    place: 'after',
    // Documented as a preview by its maker.
    acpArgs: ['--acp', '--stdio'],
    readOutput: readCopilot,
    progress: shortLine,
  }),
};
