import { DEFAULT_BOT_ID } from './bots';
import { FlowDefinition } from './flows';
import type { FlowStep } from './flows';

/** A ready-made flow the owner can start from. Copied into settings when chosen, then theirs to change. */
export interface FlowTemplate {
  id: string;
  title: string;
  /** One or two sentences in plain words. */
  blurb: string;
  /** Tools the bots named in the flow need switched on. */
  needs: string[];
  flow: FlowDefinition;
}

/** Above this many turns the page asks for a second click before a workflow starts. */
export const FLOW_CONFIRM_ABOVE_AGENT_RUNS = 16;

/** Said with the estimate of any workflow that starts more than one turn (requirement D2's note on what fan-out costs). */
export const FLOW_FAN_OUT_WARNING = 'Running many bots on a job usually costs 2 to 5 times as much as one bot doing it alone, and can cost up to 15 times as much.';

/**
 * What is wrong with a flow that its shape alone does not show: a step that
 * points at a step after it, at itself or at one that has no result. Null
 * when it can be run.
 */
export function flowProblem(flow: FlowDefinition, botExists: (botId: string) => boolean): string | null {
  const seen = new Map<string, FlowStep['kind']>();
  const hasResult = (id: string): boolean => {
    const kind = seen.get(id);
    return kind === 'ask' || kind === 'each' || kind === 'until';
  };
  for (const step of flow.steps) {
    const bots: string[] = [];
    if (step.kind === 'ask' || step.kind === 'each' || step.kind === 'until') bots.push(step.botId);
    if (step.kind === 'report' && step.botId !== undefined) bots.push(step.botId);
    const check = step.kind === 'verify' ? step.check : step.kind === 'until' ? step.check : undefined;
    if (check?.kind === 'reviewer') bots.push(check.botId);
    for (const botId of bots) if (!botExists(botId)) return `Step "${step.id}" names a bot that no longer exists.`;
    if (step.kind === 'verify' && !hasResult(step.of)) return `Step "${step.id}" checks "${step.of}", which is not an earlier step with a result.`;
    if (step.kind === 'each' && step.over.from === 'step' && !hasResult(step.over.stepId)) {
      return `Step "${step.id}" takes its items from "${step.over.stepId}", which is not an earlier step with a result.`;
    }
    seen.set(step.id, step.kind);
  }
  return null;
}

/**
 * The two launch workflows that need workflow mode (requirement D8): the
 * same job over every file in a folder, and a look at code changes that
 * have not been committed. Both name the first bot; the page puts the bot
 * the owner picks in its place.
 *
 * Neither has been run against a real model in this build: they are tested
 * with scripted answers only.
 */
export const FLOW_TEMPLATES: readonly FlowTemplate[] = [
  {
    id: 'every-file',
    title: 'Do the same job for every file in a folder',
    blurb: 'You say what should be done once. A bot does it for each file in a folder of its workspace, several at a time, and you get one summary at the end.',
    needs: ['read_file'],
    flow: FlowDefinition.parse({
      id: 'every-file',
      name: 'Do the same job for every file in a folder',
      description:
        'Does one job for each file in a folder, several files at a time, checks that every file got an answer, and writes one summary. Type the job when you start it. To use another folder, or only some kinds of file, change the first step.',
      inputLabel: 'What should be done with each file?',
      steps: [
        {
          kind: 'each',
          id: 'files',
          over: { from: 'files', folder: '.' },
          botId: DEFAULT_BOT_ID,
          prompt: 'Do this job for one file:\n\n{{input}}\n\nThe file is {{item}}. Work on this one file only. When you are done, say in a few lines what you did or found.',
          maxParallel: 4,
          maxItems: 128,
        },
        { kind: 'verify', id: 'answered', of: 'files', check: { kind: 'not-empty' }, onFail: 'continue' },
        { kind: 'report', id: 'summary' },
      ],
      budget: { maxAgentRuns: 128, maxParallel: 4, maxMinutes: 120 },
    }),
  },
  {
    id: 'check-code-changes',
    title: 'Check my code changes',
    blurb: 'A bot reads the changes in its folder that have not been committed yet and tells you what it would look at again before you commit. It is told to change nothing. Needs Git, and a computer where the app can keep a bot\'s commands inside its folder and Git can run there: today that is Linux. On Windows a Git command runs outside the protective container and only while you are there to see it, so from a workflow only if you switched that on in Settings; on macOS a workflow cannot run commands at all.',
    needs: ['read_file', 'list_files', 'search_files', 'run_command'],
    flow: FlowDefinition.parse({
      id: 'check-code-changes',
      name: 'Check my code changes',
      description:
        'Needs Git on this computer, and a bot whose folder is a Git project and that may run commands. The bot is given only the tools for reading files and running commands, and is told to look and not to change anything. Where commands are kept inside the bot\'s folder (Linux, and a Windows PC where the protective container is in force), a command that needs your OK waits in Approvals; answer there, then press Resume. Where they are not (macOS today, and a Windows PC where the container is not in force), a workflow\'s bot is not given the command tool at all, so this workflow cannot do its job there. On Windows Git cannot start inside the container, and outside it a Git command runs only while you are at the app, on your approval or on a choice you made to stop being asked. So there this workflow can do its job only if you switched on in Settings that Git goes on while you are away, and have stopped being asked for looking commands in that bot\'s folder.',
      steps: [
        {
          kind: 'ask',
          id: 'review',
          botId: DEFAULT_BOT_ID,
          prompt: [
            'Review the changes in this folder that have not been committed yet.',
            'Find them with `git status --short` and `git diff HEAD`, and read the changed files where you need more of the code around a change.',
            'Do not change, create or delete any file, and do not commit anything. Only read.',
            'Then report, most serious first: mistakes that would make the code do the wrong thing, anything risky (lost data, a secret in the code, a changed behaviour nobody asked for), and tests that are missing. Name the file and the line for each. If there are no uncommitted changes, say so. If the changes look fine, say that plainly and do not invent problems.',
          ].join('\n\n'),
          tools: ['read_file', 'list_files', 'search_files', 'run_command'],
        },
        { kind: 'verify', id: 'answered', of: 'review', check: { kind: 'not-empty' }, onFail: 'stop' },
        { kind: 'report', id: 'summary' },
      ],
      budget: { maxAgentRuns: 8, maxParallel: 1, maxMinutes: 60 },
    }),
  },
];
