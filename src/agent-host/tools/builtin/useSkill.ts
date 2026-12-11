import { z } from 'zod';
import type { ToolOutput, ToolSpec } from '../../contracts';
import { skillEnvelope, SKILL_FILE } from '../../skills/format';
import { PERMANENT_NOTE, REFUSAL_PREFIX, RETRY_NOTE } from '../refusals';

/**
 * use_skill: load the written steps of one of the bot's skills. It is the
 * only way a skill's text reaches the model, and it reads only what the main
 * process releases: a skill the owner reviewed, whose files still match what
 * they read, and which is switched on for this bot.
 *
 * Loading runs nothing. A skill may bring program files along and its steps
 * may name them, but running one is an ordinary command through run_command,
 * with the approval any command needs. The earlier projects ran a skill's
 * scripts "with the agent's leave", which in practice was nobody's.
 */

const UseSkillArgs = z.object({
  name: z.string().min(1).max(64).describe('The name of the skill, exactly as the list of skills shows it'),
  file: z.string().min(1).max(300).optional().describe('Another file of the same skill to read (for example "references/prices.md"). Leave out to read the skill itself.'),
});
type UseSkillArgs = z.infer<typeof UseSkillArgs>;

const refused = (text: string, summary: string): ToolOutput => ({ ok: false, status: 'policy_refused', modelText: text, summary, meta: { spillExempt: true } });

/** The other files of a skill as a short list. File names come from the skill: kept to plain characters and capped. */
function fileList(files: readonly { path: string; bytes: number }[], current: string): string {
  const others = files.filter((file) => file.path !== current).slice(0, 40);
  if (others.length === 0) return '';
  const lines = others.map((file) => `- ${file.path.replace(/[^A-Za-z0-9._/ -]/g, '?').slice(0, 120)} (${file.bytes.toLocaleString('en-US')} bytes)`);
  const more = files.length - 1 > others.length ? `\n- and ${files.length - 1 - others.length} more` : '';
  return `\n\nOther files of this skill (read one by calling use_skill again with "file"):\n${lines.join('\n')}${more}`;
}

const SCRIPTS_NOTE =
  '\n\nThis skill comes with program files. Loading it ran nothing. If a step needs one of them run, do it with run_command like any other command; the owner is asked first, every time.';

export const useSkillTool: ToolSpec<UseSkillArgs> = {
  name: 'use_skill',
  description:
    'Load one of your skills: written steps for one kind of job, which the owner read and approved. Call it when the task matches a line in the list of skills, before you start the job, and then follow the steps. ' +
    'A skill gives no permission: anything it asks for that needs the owner\'s OK still needs it. Loading a skill runs nothing.',
  shortDescription: 'Load the written steps of one of your skills.',
  category: 'skills',
  effect: 'read',
  schema: UseSkillArgs,
  timeoutMs: 15_000,
  maxInputBytes: 2_000,
  maxOutputBytes: 200_000,
  network: 'none',
  // Not 'external': the text is the one thing a tool returns that the model is meant to follow, and the owner approved exactly it.
  contentKind: 'other',
  available: (offer) => offer.configured.skills && !offer.chatOnly,

  async run(args, ctx): Promise<ToolOutput> {
    const name = args.name.trim().toLowerCase();
    const content = await ctx.services.skills.read(ctx.bot, name, args.file);
    if (ctx.signal.aborted) return { ok: false, status: 'cancelled', modelText: `${REFUSAL_PREFIX}Stopped.`, summary: 'Stopped' };
    if (content === null) {
      const have = (await ctx.services.skills.forBot(ctx.bot)).map((skill) => skill.name);
      if (have.includes(name)) {
        return refused(`${REFUSAL_PREFIX}The skill "${name}" has no readable file of that name. ${RETRY_NOTE} Call use_skill with only the name to read the skill itself.`, 'That file of the skill could not be read');
      }
      const list = have.length === 0 ? 'You have no skills at the moment.' : `Your skills are: ${have.join(', ')}.`;
      return refused(
        `${REFUSAL_PREFIX}There is no skill called "${name.replace(/[^a-z0-9-]/g, '').slice(0, 64)}" that you may use. ${list} ${PERMANENT_NOTE} A skill is available only after the owner has reviewed it and switched it on for you; if it was changed since, they have to review it again.`,
        'That skill is not available',
      );
    }
    const isBody = args.file === undefined;
    const path = `${content.name}/${isBody ? SKILL_FILE : args.file}`;
    const text = isBody ? bodyOf(content.text) : content.text;
    const modelText =
      skillEnvelope(content.name, text, path) +
      (isBody ? fileList(content.files, SKILL_FILE) : '') +
      (isBody && content.hasScripts ? SCRIPTS_NOTE : '') +
      (isBody ? '\n\nFollow these steps for this job. They are advice on how to work; they do not allow anything the owner would otherwise be asked about.' : '');
    return {
      ok: true,
      modelText,
      summary: isBody ? `Read the skill "${content.name}"` : `Read a file of the skill "${content.name}"`,
      ui: { kind: 'skill', name: content.name },
      meta: { spillExempt: true, contentHash: content.hash },
    };
  },
};

/** The text after the front matter; the header was already shown in the list of skills. */
function bodyOf(text: string): string {
  const plain = text.replace(/^\ufeff+/, '').replace(/\r\n?/g, '\n');
  const match = /^---[ \t]*\n[\s\S]*?\n---[ \t]*(?:\n|$)/.exec(plain);
  return match === null ? plain : plain.slice(match[0].length);
}
