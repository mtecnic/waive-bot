import { SkillName, type SkillContent, type SkillIndexEntry, type SkillInstallResult } from '../../shared/skills';
import type { TrustAnswer } from '../../shared/trust';
import type { Log, ProjectInstructions, SkillService } from '../contracts';
import { fitProjectInstructions, PROJECT_CEILING_CHARS, PROJECT_INSTRUCTIONS_FILE, renderSkillIndex } from './format';
import { readGatedFiles } from './workspace';

export interface SkillServiceDeps {
  /** Answered by the main process, which holds what was reviewed: the host cannot mark anything reviewed. */
  list(botId: string): Promise<SkillIndexEntry[]>;
  read(botId: string, name: string, file?: string): Promise<SkillContent | null>;
  propose(botId: string, name: string, body: string): Promise<SkillInstallResult>;
  /** Asks main whether the owner trusted this folder with exactly these files; 'untrusted' also puts the question to the owner. */
  trustCheck(botId: string, folder: string, digest: string, files: string[]): Promise<TrustAnswer>;
  audit(entry: { botId?: string; action: string; status: string; resource?: string; detail?: string }): void;
  now(): Date;
  log: Log;
}

/** The most file names sent with a trust question (the control channel's limit). The digest still covers every file. */
const TRUST_FILES_SHOWN = 64;
const BODY_CACHE_MAX = 64;

/**
 * Skills as the agent host sees them: the index for a prompt, one skill's
 * text on request, a bot's suggestion for a new one, and a trusted
 * workspace's own instructions.
 *
 * The host decides nothing here. Which skills a bot has, and whether their
 * files still match what the owner read, is asked of the main process on
 * every turn; this module only renders the answer. A text it keeps is kept
 * under the hash main gave for it, so a skill that changes is read again and
 * a skill main no longer lists is not served from memory.
 */
export function createSkillService(deps: SkillServiceDeps): SkillService {
  const bodies = new Map<string, SkillContent>();
  const reportedCuts = new Set<string>();

  const forBot: SkillService['forBot'] = async (bot) => {
    // No question to main for a bot with nothing switched on: the common case costs nothing.
    if (bot.skills.length === 0) return [];
    let listed: SkillIndexEntry[];
    try {
      listed = await deps.list(bot.id);
    } catch (err) {
      // No answer means no skills, never all of them.
      deps.log('skills: the list could not be read', err);
      return [];
    }
    const wanted = new Set(bot.skills);
    // Main already filters by the bot's list; filtered again here so a fault there cannot widen it.
    return listed.filter((entry) => wanted.has(entry.name) && SkillName.safeParse(entry.name).success);
  };

  const read: SkillService['read'] = async (bot, name, file) => {
    if (!SkillName.safeParse(name).success) return null;
    const entry = (await forBot(bot)).find((skill) => skill.name === name);
    if (entry === undefined) return null;
    const key = `${name}\n${entry.hash}\n${file ?? ''}`;
    const cached = bodies.get(key);
    if (cached !== undefined) return cached;
    let content: SkillContent | null;
    try {
      content = await deps.read(bot.id, name, file);
    } catch (err) {
      deps.log('skills: a skill could not be read', err);
      return null;
    }
    if (content === null || content.name !== name) return null;
    if (content.hash === entry.hash) {
      if (bodies.size >= BODY_CACHE_MAX) bodies.clear();
      bodies.set(key, content);
    }
    deps.audit({ botId: bot.id, action: 'use', status: 'ok', resource: file === undefined ? name : `${name}/${file}`.slice(0, 300) });
    return content;
  };

  const projectInstructions = async (bot: Parameters<SkillService['projectInstructions']>[0], workspaceRoot: string, windowTokens: number | undefined): Promise<ProjectInstructions | null> => {
    const gated = await readGatedFiles(workspaceRoot);
    // A folder that brings nothing has nothing to trust, and nobody is asked.
    if (gated === null) return null;
    const answer = await deps.trustCheck(bot.id, gated.folder, gated.digest, gated.files.slice(0, TRUST_FILES_SHOWN).map((file) => file.path));
    // Only the plain word is trust. 'changed' and 'untrusted' contribute nothing at all, not the old text and not a part of the new.
    if (answer !== 'trusted' || gated.overflow) return null;
    const file = gated.files.find((entry) => entry.path === PROJECT_INSTRUCTIONS_FILE && entry.link !== true);
    if (file === undefined) return null;
    // The bytes the digest was taken over, not a second read of the file: what is used is what was asked about.
    const fitted = fitProjectInstructions(file.bytes.toString('utf8'), windowTokens, PROJECT_CEILING_CHARS);
    if (fitted?.truncated !== undefined) {
      const key = `${gated.folder}\n${gated.digest}\n${fitted.truncated.keptChars}`;
      if (!reportedCuts.has(key)) {
        if (reportedCuts.size > 200) reportedCuts.clear();
        reportedCuts.add(key);
        deps.audit({
          botId: bot.id,
          action: 'instructions-cut',
          status: 'ok',
          resource: gated.folder,
          detail: `${PROJECT_INSTRUCTIONS_FILE}: ${fitted.truncated.keptChars} of ${fitted.truncated.totalChars} characters used`,
        });
      }
    }
    return fitted;
  };

  return {
    forBot,
    index: async (bot, budgetChars) => renderSkillIndex(await forBot(bot), budgetChars),
    read,
    propose: async (bot, input) => {
      try {
        return await deps.propose(bot.id, input.name, input.body);
      } catch (err) {
        deps.log('skills: a suggestion could not be sent', err);
        return { ok: false, message: 'The suggestion could not be saved.', findings: [] };
      }
    },
    projectInstructions: (bot, workspaceRoot, windowTokens) =>
      projectInstructions(bot, workspaceRoot, windowTokens).catch((err: unknown) => {
        deps.log('skills: the folder\'s instructions could not be read', err);
        return null;
      }),
    invalidate: () => bodies.clear(),
  };
}
