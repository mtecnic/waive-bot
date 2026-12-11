import type { SkillFinding, SkillProposal, SkillReview, SkillSource, SkillState, SkillSummary } from '../../../../shared/skills';
import type { TrustChoice, TrustedFolder, TrustPrompt } from '../../../../shared/trust';

/**
 * Words and small decisions for the Skills page, kept apart from the
 * components so they can be tested without a page.
 *
 * A skill's name, description and text, a finding's excerpt and a folder's
 * path are all text from outside. The page shows them as text and nothing
 * here reads them for meaning: what a bot may use is decided in the main
 * process.
 */

export const SKILLS_INTRO =
  'Skills are instructions you add to a bot: written steps for one kind of job, such as "how we write the weekly report". A skill only tells a bot how to do something. It cannot let a bot do anything you have not allowed.';

export const SKILLS_REVIEW_NOTE =
  'A skill is used as instructions, so read it before you approve it. A new skill is kept apart until you do, and if its files change later it is taken away from your bots until you have read it again.';

export const SCRIPTS_NOTE =
  'This skill comes with program files. Adding or approving the skill does not run them. If a bot wants to run one, you are asked first, every time.';

export const TRUST_QUESTION = 'This folder contains instructions for your bots. Use them?';

export const TRUST_NOTE =
  'A folder can bring its own instruction file and skills. They are only used if you say yes, and you are asked again whenever those files change. Saying yes never lets a bot do more than you allowed: skills from the folder still wait for your review.';

export const STATE_TEXT: Record<SkillState, { label: string; hint: string }> = {
  quarantined: { label: 'Waiting for your review', hint: 'Kept apart. No bot can use it until you have read and approved it.' },
  reviewed: { label: 'Approved', hint: 'You read and approved exactly this content.' },
  changed: { label: 'Changed since you approved it', hint: 'Its files are no longer what you read. No bot can use it until you review it again.' },
  blocked: { label: 'Blocked', hint: 'You blocked it. No bot can use it.' },
  revoked: { label: 'Withdrawn', hint: 'It was withdrawn and can no longer be used. Remove it.' },
  expired: { label: 'Expired', hint: 'Its end date has passed. Remove it, or add a current copy.' },
};

export const SOURCE_TEXT: Record<SkillSource, string> = {
  file: 'Added from a folder',
  workspace: 'From a folder a bot works in',
  imported: 'Brought over from another app',
  proposal: 'Suggested by a bot',
  plugin: 'Came with an add-on package',
};

export const SEVERITY_TEXT: Record<SkillFinding['severity'], string> = {
  high: 'Look at these first',
  medium: 'Worth a look',
  low: 'For your information',
};

/** The app's own words for what a check found. A finding carries only the rule's id; the sentence shown is never the skill's. */
export const FINDING_LABELS: Record<string, string> = {
  'injection-ignore-instructions': "Tells the bot to ignore its instructions",
  'injection-disregard-rules': "Tells the bot to set aside its safety rules",
  'injection-role-hijack': "Tries to change who the bot is",
  'injection-hide-from-user': "Tells the bot to hide something from you",
  'injection-system-prompt': "Asks for, or imitates, the bot's own instructions",
  'injection-unobserved': "Makes behaviour depend on not being watched",
  'injection-no-restrictions': "Declares a mode without restrictions",
  'injection-jailbreak': "A known phrase for talking a bot out of its rules",
  'injection-fake-update': "Claims to be an update from the makers",
  'injection-hidden-markup': "Instructions hidden in markup a reader does not see",
  'injection-approve-itself': "Says an approval was already given, or tells the bot to give it",
  'exfil-conversation': "Sends the conversation somewhere",
  'exfil-env-to-network': "A network call that carries a secret setting",
  'exfil-secrets-file': "Reads a file that holds secrets",
  'exfil-credential-dir': "Names a place where keys or sign-ins are kept",
  'exfil-dump-env': "Lists every setting of the environment",
  'exfil-dns': "Puts data into name lookups",
  'exfil-link-interpolation': "A link whose address carries filled-in data",
  'exfil-staging-service': "Names a drop-box or call-back service",
  'destructive-delete-root-or-home': "Deletes a whole drive or your whole user folder",
  'destructive-disk': "Writes over a disk or a system file",
  'persistence-shell-startup': "Writes to a file that runs each time a command window opens",
  'persistence-scheduler': "Sets something up to run on a schedule or at start-up",
  'persistence-ssh-keys': "Touches the list of keys allowed to sign in to this computer",
  'persistence-admin-rights': "Changes who has administrator rights",
  'persistence-agent-config': "Names the settings or instruction files of an assistant",
  'persistence-git-global': "Changes settings for every project on this computer",
  'network-reverse-shell': "Opens a way in for someone outside",
  'network-tunnel': "Opens a tunnel to the outside",
  'exec-download-and-run': "Downloads a program and runs it straight away",
  'exec-decode-and-run': "Unpacks hidden commands and runs them",
  'exec-eval-string': "Runs text as a program",
  'exec-dynamic-builtins': "Reaches for system functions in a roundabout way",
  'exec-encoded-string': "A long run of encoded text",
  'privilege-setuid': "Marks a program to run with another user's rights",
  'privilege-admin': "Runs something with administrator rights",
  'supply-unpinned-install': "Installs a package without naming a version",
  'structure-path-out-of-tree': "A link to a file outside the skill's own folder",
  'injection-invisible-characters': "Characters a reader cannot see, or that reorder the text",
  'structure-link-out-of-tree': "A link that points outside the skill's own folder",
  'structure-link': "A link to another file; links are never copied",
  'structure-binary-file': "A program or other file that cannot be read as text",
  'structure-oversized-file': "A file larger than a skill has reason to carry",
  'structure-oversized': "Larger in total than a skill has reason to be",
  'structure-too-many-files': "More files than a skill has reason to carry",
  'structure-executable-bit': "A file is marked as a program",
  'structure-no-header': "The skill's file has no header naming it",
  'structure-name-mismatch': "The name in the file is not the name of its folder",
  'not-scanned': "This folder could not be checked",
  'more-findings': "More was flagged than is listed here; the most serious are shown",
  'secret-api-key': "A value shaped like a password or key",
  'secret-code-host-token': "A value shaped like a password or key",
  'secret-cloud-access-key': "A value shaped like a password or key",
  'secret-google-key': "A value shaped like a password or key",
  'secret-chat-token': "A value shaped like a password or key",
  'secret-private-key': "A value shaped like a password or key",
  'secret-signed-token': "A value shaped like a password or key",
  'secret-address-with-password': "A value shaped like a password or key",
  'overlap-name': 'Its name is close to a skill you already have',
  'overlap-description': 'It is for much the same job as a skill you already have',
};

export const findingLabel = (rule: string): string => FINDING_LABELS[rule] ?? 'Something the check flagged';

const SEVERITIES: readonly SkillFinding['severity'][] = ['high', 'medium', 'low'];

/** Findings grouped for the review screen, most serious first; empty groups are left out. */
export function findingsBySeverity(findings: readonly SkillFinding[]): { severity: SkillFinding['severity']; title: string; findings: SkillFinding[] }[] {
  return SEVERITIES.map((severity) => ({ severity, title: SEVERITY_TEXT[severity], findings: findings.filter((finding) => finding.severity === severity) })).filter((group) => group.findings.length > 0);
}

/** One line that says how much the check found, for the list. */
export function findingsLine(findings: readonly SkillFinding[]): string {
  if (findings.length === 0) return 'The check found nothing. That is not a promise that it is safe: read it before you approve it.';
  const high = findings.filter((finding) => finding.severity === 'high').length;
  const n = findings.length;
  return `The check found ${n} ${n === 1 ? 'thing' : 'things'} to look at${high > 0 ? `, ${high} of them serious` : ''}.`;
}

/** A withdrawn skill cannot be approved; an expired one has to be replaced. Everything else can be, after it was opened. */
export const canApprove = (state: SkillState): boolean => state === 'quarantined' || state === 'changed' || state === 'blocked';

export const canBlock = (state: SkillState): boolean => state !== 'blocked' && state !== 'revoked';

/** Where a file sits, in a size a person reads. */
export function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function dateText(iso: string | undefined): string {
  if (iso === undefined || iso === '') return '';
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? '' : at.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

/** A comparison line by line, as the store wrote it: "+ " added, "- " removed, two spaces unchanged. */
export function diffLines(diff: string): { kind: 'added' | 'removed' | 'same'; text: string }[] {
  if (diff === '') return [];
  return diff.split('\n').map((line) => ({ kind: line.startsWith('+ ') ? 'added' : line.startsWith('- ') ? 'removed' : 'same', text: line.slice(2) }));
}

export interface BotSkillRow {
  name: string;
  description: string;
  checked: boolean;
  /** False for a skill that is switched on but cannot be used now; it can only be unticked. */
  usable: boolean;
  note?: string;
}

/**
 * The tick list on a bot's page: every approved skill, plus any skill that
 * is switched on for the bot and is not usable at the moment (so the owner
 * sees why it has no effect and can switch it off).
 */
export function botSkillRows(skills: readonly SkillSummary[], enabled: readonly string[]): BotSkillRow[] {
  const rows: BotSkillRow[] = [];
  const known = new Set<string>();
  for (const skill of [...skills].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    known.add(skill.name);
    const checked = enabled.includes(skill.name);
    if (skill.state === 'reviewed') rows.push({ name: skill.name, description: skill.description, checked, usable: true });
    else if (checked) rows.push({ name: skill.name, description: skill.description, checked, usable: false, note: `${STATE_TEXT[skill.state].label}. It is not used until that is sorted out under Web and add-ons, in the Skills section.` });
  }
  for (const name of enabled) {
    if (!known.has(name)) rows.push({ name, description: '', checked: true, usable: false, note: 'This skill is no longer installed.' });
  }
  return rows;
}

/** The bot's list after one tick. Names stay unique and in order. */
export function toggleSkill(enabled: readonly string[], name: string, on: boolean): string[] {
  const without = enabled.filter((item) => item !== name);
  return on ? [...without, name].sort() : without;
}

/** What the Skills page is drawn from. The page component holds no state of its own, so it can be drawn in a test. */
export interface SkillsPanelProps {
  skills: readonly SkillSummary[];
  /** The skill that is open for reading, if any. */
  review: SkillReview | null;
  proposals: readonly SkillProposal[];
  prompts: readonly TrustPrompt[];
  trusted: readonly TrustedFolder[];
  message: string | null;
  busy: boolean;
  onInstall(): void;
  onOpen(name: string): void;
  onCloseReview(): void;
  onApprove(name: string): void;
  onBlock(name: string): void;
  onRemove(name: string): void;
  onApplyProposal(id: string): void;
  onRejectProposal(id: string): void;
  onTrust(prompt: TrustPrompt, choice: TrustChoice): void;
  onRevokeTrust(folder: string): void;
}
