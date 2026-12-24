import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createCalendarService } from '../../../src/agent-host/calendar/service';
import { createContactsTools } from '../../../src/agent-host/contacts/service';
import type { AnyToolSpec } from '../../../src/agent-host/contracts';
import { createMailTools } from '../../../src/agent-host/mail/tools/index';
import { delegateTool } from '../../../src/agent-host/tools/builtin/delegate';
import { editFileTool } from '../../../src/agent-host/tools/builtin/editApply';
import { deleteFileTool, listFilesTool, readFileTool, searchFilesTool, writeFileTool } from '../../../src/agent-host/tools/builtin/files';
import { dailyNoteTool, memorySearchTool, rememberTool } from '../../../src/agent-host/tools/builtin/memory';
import { notesTool } from '../../../src/agent-host/tools/builtin/notes';
import { readDocumentTool } from '../../../src/agent-host/tools/builtin/readDocument';
import { writeSpreadsheetTool } from '../../../src/agent-host/tools/builtin/writeSpreadsheet';
import { remindTool } from '../../../src/agent-host/tools/builtin/remind';
import { scheduleTool } from '../../../src/agent-host/tools/builtin/schedule';
import { createRunCommandTool } from '../../../src/agent-host/tools/builtin/shell';
import { todoTool } from '../../../src/agent-host/tools/builtin/todo';
import { watchPageTool } from '../../../src/agent-host/tools/builtin/watchPage';
import { webFetchTool } from '../../../src/agent-host/tools/builtin/webFetch';
import { toToolParameters } from '../../../src/agent-host/tools/schema';
import { canonicalJson } from '../../../src/shared/canonical';
import { Settings } from '../../../src/shared/settings';
import { browserTools } from '../../../src/agent-host/tools/builtin/browser';
import { checkTasksTool } from '../../../src/agent-host/tools/builtin/checkTasks';
import { handOffTool } from '../../../src/agent-host/tools/builtin/handOff';
import { proposeSkillTool } from '../../../src/agent-host/tools/builtin/proposeSkill';
import { useSkillTool } from '../../../src/agent-host/tools/builtin/useSkill';
import { webSearchTool } from '../../../src/agent-host/tools/builtin/webSearch';
import { desktopTools } from '../../../src/agent-host/tools/builtin/desktop';
import { delegateTasksTool } from '../../../src/agent-host/tools/builtin/delegateTasks';
import { researchTools } from '../../../src/agent-host/tools/builtin/research';
import { runEngineTool } from '../../../src/agent-host/tools/builtin/runEngine';
import { TOOLS_NOT_BUILT } from '../../../src/renderer/src/features/bots/botCopy';
import { BUILTIN_TOOL_NAMES } from '../../../src/shared/tools';

/**
 * A tool description is behaviour (P-178). In the earlier project 1,316
 * ranged file reads went through a shell command until the read tool's
 * description said how to read a range: one sentence changed what the model
 * did, in a way no code review of the tool would have shown.
 *
 * So what a model is told about each built-in tool (its name, its
 * description, and its parameters with their descriptions) is pinned by hash
 * in test/evals/toolDescriptions.snapshot.json. Changing any of it fails
 * this test until the change has been looked at against an eval run and the
 * snapshot updated on purpose.
 */

const SNAPSHOT = join(__dirname, '..', '..', 'evals', 'toolDescriptions.snapshot.json');
const HOW_TO_UPDATE =
  'A tool description is behaviour: it decides which tool a model picks and how it fills the arguments. ' +
  'Before accepting this change, run the evals (npm run evals), read the conduct figures for the tasks that use the tool (tool calls, harness errors by kind), ' +
  'and review the new wording. Then update the snapshot on purpose: UPDATE_TOOL_SNAPSHOT=1 npx vitest run test/unit/workflows/toolDescriptions.test.ts';

/** Every built-in tool as the host registers it. The mail, calendar and contacts tools are built with nothing behind them: only their descriptions are read. */
function builtinTools(): AnyToolSpec[] {
  const nothing = {} as never;
  const calendar = createCalendarService({ settings: () => Settings.parse({}), resolveCredential: () => Promise.resolve({ ok: false, reason: 'unknown' }), deferred: { on: () => undefined }, audit: { append: () => Promise.resolve(0) }, now: () => new Date(0), log: () => undefined } as never);
  return [
    readFileTool,
    listFilesTool,
    searchFilesTool,
    writeFileTool,
    editFileTool,
    deleteFileTool,
    // The wording for sh, on every system; the Windows wording is pinned beside it (see below).
    createRunCommandTool({ platform: 'linux' }),
    webFetchTool,
    todoTool,
    notesTool,
    memorySearchTool,
    rememberTool,
    dailyNoteTool,
    delegateTool,
    scheduleTool,
    remindTool,
    readDocumentTool,
    writeSpreadsheetTool,
    watchPageTool,
    webSearchTool,
    ...browserTools,
    useSkillTool,
    proposeSkillTool,
    handOffTool,
    checkTasksTool,
    runEngineTool,
    ...desktopTools,
    ...researchTools,
    delegateTasksTool,
    ...createMailTools({ mail: nothing, outbox: nothing, attachments: nothing }),
    ...calendar.tools(),
    ...createContactsTools(nothing),
  ] as AnyToolSpec[];
}

/** The snapshot's name for run_command as it is described on Windows. */
const WINDOWS_RUN_COMMAND = 'run_command (on Windows)';

/** What the model is told about one tool, as one hash. */
function describeHash(spec: Pick<AnyToolSpec, 'name' | 'description' | 'schema'>): string {
  return createHash('sha256')
    .update(canonicalJson({ name: spec.name, description: spec.description, parameters: toToolParameters(spec.schema) }))
    .digest('hex');
}

describe('tool descriptions are pinned (P-178)', () => {
  const tools = builtinTools();
  const byName: Record<string, string> = Object.fromEntries(tools.map((spec) => [spec.name, describeHash(spec)] as const));
  // run_command is described differently on Windows (it names PowerShell and its syntax). Both wordings are
  // pinned, each under a name of its own, on whatever system the test runs: the snapshot is one file for all.
  const current: Record<string, string> = Object.fromEntries(
    Object.entries({ ...byName, [WINDOWS_RUN_COMMAND]: describeHash(createRunCommandTool({ platform: 'win32' })) }).sort(([a], [b]) => a.localeCompare(b)),
  );

  if (process.env.UPDATE_TOOL_SNAPSHOT === '1') writeFileSync(SNAPSHOT, `${JSON.stringify(current, null, 2)}\n`);

  it('covers every built-in tool, so a new one cannot ship unpinned', () => {
    // A tool that is named and not built yet would have no description to pin; none is left unbuilt today.
    expect(Object.keys(byName).sort()).toEqual([...BUILTIN_TOOL_NAMES].filter((name) => !TOOLS_NOT_BUILT.includes(name)).sort());
  });

  it('matches the snapshot: a changed name, description or parameter description fails until it was reviewed against the evals', () => {
    expect(existsSync(SNAPSHOT), `${SNAPSHOT} is missing. ${HOW_TO_UPDATE}`).toBe(true);
    const pinned = JSON.parse(readFileSync(SNAPSHOT, 'utf8')) as Record<string, string>;
    const changed = Object.keys(current).filter((name) => pinned[name] !== undefined && pinned[name] !== current[name]);
    const added = Object.keys(current).filter((name) => pinned[name] === undefined);
    const removed = Object.keys(pinned).filter((name) => current[name] === undefined);
    const problems = [
      ...(changed.length > 0 ? [`changed: ${changed.join(', ')}`] : []),
      ...(added.length > 0 ? [`new, not in the snapshot: ${added.join(', ')}`] : []),
      ...(removed.length > 0 ? [`in the snapshot but gone: ${removed.join(', ')}`] : []),
    ];
    expect(problems, `What a model is told about these tools is not what the snapshot holds (${problems.join('; ')}). ${HOW_TO_UPDATE}`).toEqual([]);
  });

  it('notices one changed word, in a description or in a parameter description', () => {
    const before = describeHash(readFileTool);
    expect(describeHash({ ...readFileTool, description: `${readFileTool.description} Now.` })).not.toBe(before);
    expect(describeHash({ ...readFileTool, name: 'read_a_file' })).not.toBe(before);
    // The same tool with one parameter described differently.
    const worded = (words: string): string => describeHash({ name: 'sample', description: 'A sample tool.', schema: z.object({ url: z.string().describe(words) }) });
    expect(worded('The address of the page')).not.toBe(worded('Where to look'));
    expect(worded('Where to look')).toBe(worded('Where to look'));
    // And the same content hashes the same, whatever order the keys come in.
    expect(describeHash({ schema: readFileTool.schema, description: readFileTool.description, name: readFileTool.name })).toBe(before);
  });

  it('says what to do when it fails', () => {
    expect(HOW_TO_UPDATE).toMatch(/npm run evals/);
    expect(HOW_TO_UPDATE).toMatch(/review/);
    expect(HOW_TO_UPDATE).toMatch(/UPDATE_TOOL_SNAPSHOT=1/);
  });
});
