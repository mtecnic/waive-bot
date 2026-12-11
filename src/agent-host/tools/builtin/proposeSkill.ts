import { z } from 'zod';
import { SKILL_BODY_MAX_CHARS } from '../../../shared/skills';
import type { ApprovalDescriptor, ToolOutput, ToolSpec } from '../../contracts';
import { SKILL_ENVELOPE_MAX_CHARS, SKILL_INDEX_TIERS } from '../../skills/format';
import { statusLine } from '../guardrails';
import { REFUSAL_PREFIX, RETRY_NOTE } from '../refusals';

/**
 * propose_skill: write up a way of working as a skill, for the owner to
 * look at. It never installs anything. The suggestion waits on the Skills
 * page, shown as a comparison with any skill of the same name; if the owner
 * applies it, it is checked like a skill from anywhere else and still has to
 * be approved before any bot can load it.
 *
 * The earlier projects had a tool that wrote straight into the folder skills
 * were loaded from, so a model could give its next session instructions
 * nobody had read. Here nothing a model writes becomes a loaded skill by
 * itself.
 */

const MAX_DESCRIPTION = SKILL_INDEX_TIERS[0];

const ProposeSkillArgs = z.object({
  name: z.string().min(1).max(64).describe('A short name in lower-case letters, digits and hyphens, for example "monthly-invoices"'),
  description: z.string().min(1).max(400).describe(`When to use the skill, in one sentence of at most ${MAX_DESCRIPTION} characters`),
  body: z.string().min(1).max(SKILL_BODY_MAX_CHARS).describe('The steps, in Markdown: when to use it, numbered steps with the exact details, what tends to go wrong and how to check the result'),
});
type ProposeSkillArgs = z.infer<typeof ProposeSkillArgs>;

const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

const retry = (text: string, summary: string): ToolOutput => ({ ok: false, modelText: `FAILED: ${text} ${RETRY_NOTE}`, summary, meta: { spillExempt: true } });

/** The suggestion as a SKILL.md. The description is written as a quoted string, so nothing in it can add a header line. */
export function proposalText(name: string, description: string, body: string): string {
  return `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${body.trim()}\n`;
}

export const proposeSkillTool: ToolSpec<ProposeSkillArgs> = {
  name: 'propose_skill',
  description:
    'Suggest a new skill, or a better version of one, for the owner to review: written steps for a job you worked out and would need again (the exact order, the detail that was not obvious, the mistake to avoid). ' +
    'Nothing is added by this call. The owner reads the suggestion and decides; until then no bot can load it, so do not say the skill exists. Do not use it for notes about the current task.',
  shortDescription: 'Suggest a skill for the owner to review. Nothing is added until they approve.',
  category: 'skills',
  effect: 'write',
  schema: ProposeSkillArgs,
  timeoutMs: 15_000,
  maxInputBytes: 200_000,
  maxOutputBytes: 4096,
  network: 'none',
  contentKind: 'other',
  rateLimit: { max: 5, perMs: 60_000 },
  // Not for a conversation without tools, and not for a helper started by another bot: a suggestion should come from the bot the owner talks to.
  available: (offer) => !offer.chatOnly && offer.depth === 0,

  // Goes through the approval gate like every tool that changes something. It is filed with the bot's own notes
  // ("allow" unless the bot is read only): the owner is not asked here, because the review on the Skills page is the asking.
  approval(args): Promise<ApprovalDescriptor | null> {
    return Promise.resolve({
      kind: 'tool-call',
      action: 'memory',
      ruleKey: 'tool:propose_skill',
      summary: 'Suggest a skill, to be reviewed by the owner',
      payload: { tool: 'propose_skill', name: args.name, description: args.description, body: args.body },
      reason: 'The bot wants to suggest a skill. Nothing is added until you apply and approve it under Skills.',
      alwaysAllowOffered: false,
    });
  },

  async run(args, ctx): Promise<ToolOutput> {
    const name = args.name.trim().toLowerCase();
    if (!NAME.test(name)) return retry('The name may only hold lower-case letters, digits and hyphens, and must start with a letter or digit.', 'Not suggested: the name cannot be used');
    const description = args.description.replace(/\s+/g, ' ').trim();
    if (description === '') return retry('Say in one sentence when the skill should be used.', 'Not suggested: no description');
    if (description.length > MAX_DESCRIPTION) return retry(`The description is ${description.length} characters; it has to fit the list of skills, so at most ${MAX_DESCRIPTION}.`, 'Not suggested: the description is too long');
    const body = args.body.trim();
    if (body === '') return retry('The steps are empty.', 'Not suggested: no steps');
    if (body.length > SKILL_ENVELOPE_MAX_CHARS) return retry(`The steps are ${body.length} characters; a skill is read whole each time it is used, so at most ${SKILL_ENVELOPE_MAX_CHARS}.`, 'Not suggested: the steps are too long');

    const result = await ctx.services.skills.propose(ctx.bot, { name, body: proposalText(name, description, body) });
    if (!result.ok) {
      return { ok: false, modelText: `${REFUSAL_PREFIX}The suggestion was not saved. ${result.message ?? ''}`.trim() + ` ${RETRY_NOTE} Carry on with the task, and say in your reply what you would have suggested.`, summary: 'The suggestion could not be saved', meta: { spillExempt: true } };
    }
    return {
      ok: true,
      modelText: `${statusLine(true, `the skill "${name}" was sent to the owner to review`)}\nNothing was added. No bot can load it until the owner applies and approves it under Skills. In your reply, say that it is waiting for them there; do not say the skill exists.`,
      summary: `Suggested the skill "${name}", waiting for review`,
      ui: { kind: 'skill', name },
    };
  },
};
