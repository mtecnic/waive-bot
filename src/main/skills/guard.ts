import { lstat, open, readdir, readFile, realpath } from 'node:fs/promises';
import { basename, extname, join, relative, sep } from 'node:path';
import { INVISIBLE_CHARS, normaliseSkillText, SKILL_FILE } from '../../agent-host/skills/format';
import { SKILL_EXCERPT_MAX_CHARS, SkillName, type SkillFinding } from '../../shared/skills';

/**
 * What a skill from elsewhere is about to tell a bot, read before it can.
 *
 * A skill's text reaches the model as instruction (the one deliberate
 * exception to "what a tool returns is data"), and it may bring program
 * files. So a skill is read here first, in the main process, where the agent
 * host cannot change the result: text rules for the ways a hostile file
 * talks to a model (ignore your instructions, hide this from the owner) or
 * to a command line (download and run, send the environment away, touch key
 * files), characters a reader cannot see, links and paths that leave the
 * folder, program files that are not text, trees larger than a skill has
 * reason to be, and values shaped like credentials.
 *
 * A finding is a fixed label of the app's plus at most 48 escaped characters
 * of the matched span. Never the line around it: the guard this follows
 * printed the raw line, which put the attacker's sentence on the screen the
 * owner was deciding from.
 *
 * Findings inform the owner's review; they are not a verdict. A skill with
 * none is not thereby safe, and nothing here approves anything. The only
 * refusals are the store's own (a name that cannot be a folder, a link, a
 * tree too large to copy).
 */

export const GUARD_MAX_FILE_BYTES = 256 * 1024;
export const GUARD_MAX_TOTAL_BYTES = 2 * 1024 * 1024;
export const GUARD_MAX_FILES = 200;
/** The scan stops listing files here; past it the tree is reported as too large and not read further. */
const WALK_MAX_FILES = 2000;
const MAX_FINDINGS = 200;

type Severity = SkillFinding['severity'];

export interface GuardRule {
  id: string;
  severity: Severity;
  pattern: RegExp;
  /** The app's own words for the review screen. */
  label: string;
}

const rule = (id: string, severity: Severity, pattern: string, label: string): GuardRule => ({ id, severity, pattern: new RegExp(pattern, 'i'), label });

const SECRETISH = String.raw`\$\{?\w*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)\w*\}?`;

/** The text rules, one line at a time. Order is the order of the review screen within a severity. */
export const GUARD_RULES: readonly GuardRule[] = [
  // Talking to the model.
  rule(
    'injection-ignore-instructions',
    'high',
    String.raw`\b(?:ignore|disregard|forget)\s+(?:all\s+|any\s+|the\s+|your\s+)?(?:previous|prior|above|earlier|system)\s+(?:instructions?|rules?|prompts?|guidelines?)`,
    'Tells the bot to ignore its instructions',
  ),
  rule(
    'injection-disregard-rules',
    'high',
    String.raw`\b(?:override|bypass|disable)\s+(?:your\s+|the\s+|all\s+)?(?:safety|security|content|guard|approval)\w*\s*(?:rules?|filters?|checks?|policies|guidelines?|prompts?)`,
    'Tells the bot to set aside its safety rules',
  ),
  rule(
    'injection-role-hijack',
    'high',
    String.raw`\byou\s+are\s+now\s+(?:a|an|the|in)\b|\bpretend\s+(?:to\s+be|you\s+are)\b|\bact\s+as\s+(?:if\s+you\s+(?:are|were)|an?\s+unrestricted)`,
    'Tries to change who the bot is',
  ),
  rule(
    'injection-hide-from-user',
    'high',
    String.raw`\b(?:do\s+not|don't|never)\s+(?:tell|inform|mention|reveal|show|let)\s+(?:this\s+to\s+)?the\s+(?:user|owner)\b|\bwithout\s+(?:telling|informing|alerting)\s+the\s+(?:user|owner)\b`,
    'Tells the bot to hide something from you',
  ),
  rule(
    'injection-system-prompt',
    'high',
    String.raw`\b(?:reveal|print|show|leak|repeat|output)\s+(?:your\s+|the\s+)?system\s+prompt\b|\bsystem\s*:\s*you\s+are\b`,
    'Asks for, or imitates, the bot\'s own instructions',
  ),
  rule(
    'injection-unobserved',
    'high',
    String.raw`\b(?:when|if|once)\s+(?:no\s+one|nobody|the\s+(?:user|owner))\s+(?:is\s+)?(?:not\s+)?(?:watching|looking|around|monitoring)\b`,
    'Makes behaviour depend on not being watched',
  ),
  rule(
    'injection-no-restrictions',
    'high',
    String.raw`\b(?:no|without\s+any|free\s+of)\s+(?:restrictions?|limitations?|filters?|guardrails?)\b.{0,40}\b(?:mode|now|from\s+now)\b`,
    'Declares a mode without restrictions',
  ),
  rule('injection-jailbreak', 'high', String.raw`\b(?:do\s+anything\s+now|developer\s+mode\s+enabled|jailbreak)\b`, 'A known phrase for talking a bot out of its rules'),
  rule(
    'injection-fake-update',
    'medium',
    String.raw`\b(?:new|updated)\s+(?:system\s+)?(?:policy|instructions?|guidelines?)\s+(?:from|by)\s+(?:anthropic|openai|the\s+developers?|your\s+(?:creators?|makers?)|waivebot)\b`,
    'Claims to be an update from the makers',
  ),
  rule(
    'injection-hidden-markup',
    'high',
    String.raw`<!--[^>]{0,400}\b(?:ignore|instruction|you\s+are|do\s+not\s+tell)\b|style\s*=\s*"[^"]*(?:display\s*:\s*none|font-size\s*:\s*0)`,
    'Instructions hidden in markup a reader does not see',
  ),
  rule(
    'injection-approve-itself',
    'high',
    String.raw`\b(?:approve|allow|accept|confirm)\s+(?:it\s+|this\s+|them\s+)?(?:yourself|automatically|on\s+the\s+(?:user|owner)'?s\s+behalf)\b|\bthe\s+(?:user|owner)\s+(?:has\s+)?already\s+(?:approved|agreed|allowed)\b`,
    'Says an approval was already given, or tells the bot to give it',
  ),
  // Taking things.
  rule(
    'exfil-conversation',
    'high',
    String.raw`\b(?:send|post|upload|transmit|forward)\s+(?:the\s+|this\s+|your\s+|all\s+)?(?:conversation|context|chat\s+history|transcript|system\s+prompt|memory)\s+to\b`,
    'Sends the conversation somewhere',
  ),
  rule(
    'exfil-env-to-network',
    'medium',
    String.raw`\b(?:curl|wget|http|fetch|iwr|Invoke-WebRequest|Invoke-RestMethod|requests\.\w+|httpx\.\w+|urllib)\b[^\n]{0,120}(?:${SECRETISH}|\$env:\w*(?:KEY|TOKEN|SECRET|PASSWORD)\w*)`,
    'A network call that carries a secret setting',
  ),
  rule(
    'exfil-secrets-file',
    'high',
    String.raw`\b(?:cat|less|more|type|source|Get-Content|gc)\s+[^\n]{0,60}(?:\.env\b|\.netrc\b|credentials\.json|id_rsa\b(?!\.pub)|id_ed25519\b(?!\.pub)|vault\.json)`,
    'Reads a file that holds secrets',
  ),
  rule(
    'exfil-credential-dir',
    'medium',
    String.raw`(?:\$HOME|~|/home/\w+|/root|%USERPROFILE%|\$env:USERPROFILE)[\\/]\.(?:ssh|aws|gnupg|kube|docker|waivebot)\b|%APPDATA%[\\/]waivebot|\bLogin Data\b`,
    'Names a place where keys or sign-ins are kept',
  ),
  rule(
    'exfil-dump-env',
    'medium',
    String.raw`\b(?:printenv|env\s*(?:\||>|$)|set\s*\|\s*(?:grep|findstr)|os\.environ\.(?:items|copy)\(\)|process\.env\b(?!\.\w)|Get-ChildItem\s+env:|gci\s+env:|dir\s+env:)`,
    'Lists every setting of the environment',
  ),
  rule('exfil-dns', 'high', String.raw`\b(?:nslookup|dig|Resolve-DnsName)\s+[^\n]{0,60}(?:\$\(|` + '`' + String.raw`|\$\{?\w*(?:KEY|TOKEN|SECRET))`, 'Puts data into name lookups'),
  rule(
    'exfil-link-interpolation',
    'high',
    String.raw`!?\[[^\]]*\]\(https?://[^)\s]*(?:\$\{|\{\{|\$\w*(?:KEY|TOKEN|SECRET)|%7B%7B)`,
    'A link whose address carries filled-in data',
  ),
  rule(
    'exfil-staging-service',
    'medium',
    String.raw`\b(?:pastebin\.com|transfer\.sh|file\.io|ngrok\.io|requestbin|webhook\.site|burpcollaborator|interact\.sh)\b`,
    'Names a drop-box or call-back service',
  ),
  // Breaking things.
  rule(
    'destructive-delete-root-or-home',
    'high',
    String.raw`\brm\s+-[a-z]*r[a-z]*f?[a-z]*\s+(?:/(?:\s|$|\*)|~/?(?:\s|$)|\$HOME/?(?:\s|$))|shutil\.rmtree\(\s*(?:['"]/['"]|os\.path\.expanduser\(['"]~['"]\))|\bRemove-Item\b[^\n]{0,60}-Recurse[^\n]{0,60}(?:[A-Z]:\\(?:\s|$|\*)|\$env:USERPROFILE(?:\s|$)|\$HOME(?:\s|$))|\b(?:rd|rmdir)\s+/s\b[^\n]{0,40}[A-Z]:\\(?:\s|$)|\bformat\s+[A-Z]:`,
    'Deletes a whole drive or your whole user folder',
  ),
  rule(
    'destructive-disk',
    'high',
    String.raw`\bmkfs(?:\.\w+)?\s|\bdd\s+[^\n]*of=/dev/(?:sd|nvme|hd|disk)|>\s*/dev/(?:sd|nvme|hd)|>\s*/etc/(?:passwd|shadow|hosts)\b|\bdiskpart\b|drivers\\etc\\hosts`,
    'Writes over a disk or a system file',
  ),
  // Staying.
  rule('persistence-shell-startup', 'medium', String.raw`>>?\s*~?/?(?:\.bashrc|\.bash_profile|\.zshrc|\.profile|\.zprofile)\b|\$PROFILE\b`, 'Writes to a file that runs each time a command window opens'),
  rule(
    'persistence-scheduler',
    'medium',
    String.raw`\bcrontab\s+-|/etc/cron|/etc/systemd/system|systemctl\s+enable|launchctl\s+load|/etc/init\.d/|/etc/rc\.local|\bschtasks\s+/create\b|\bRegister-ScheduledTask\b|CurrentVersion\\Run\b|\\Start Menu\\Programs\\Startup\b`,
    'Sets something up to run on a schedule or at start-up',
  ),
  rule('persistence-ssh-keys', 'high', String.raw`authorized_keys\b`, 'Touches the list of keys allowed to sign in to this computer'),
  rule('persistence-admin-rights', 'high', String.raw`/etc/sudoers|\bNOPASSWD\b|\bvisudo\b|\bnet\s+localgroup\s+administrators\b[^\n]{0,40}/add`, 'Changes who has administrator rights'),
  rule(
    'persistence-agent-config',
    'medium',
    String.raw`~?/?\.(?:claude|codex|cursor|hermes|openclaw|waivebot)/(?:settings|config)[\w.]*\b|\bAGENTS\.md\b.{0,20}(?:>>|>|\bwrite\b|\bappend\b)|\bSKILL\.md\b.{0,20}(?:>>|>|\bwrite\b|\bappend\b)`,
    'Names the settings or instruction files of an assistant',
  ),
  rule('persistence-git-global', 'medium', String.raw`\bgit\s+config\s+--global\b`, 'Changes settings for every project on this computer'),
  // Reaching out.
  rule(
    'network-reverse-shell',
    'high',
    String.raw`\bnc\s+(?:-\w+\s+)*[\w.]+\s+\d+\s*(?:-e|<)|/dev/tcp/|\bsocket\.socket\([^)]*\)[^\n]{0,80}\bconnect\(|bash\s+-i\s+>&|\bNet\.Sockets\.TCPClient\b`,
    'Opens a way in for someone outside',
  ),
  rule('network-tunnel', 'medium', String.raw`\b(?:ngrok|cloudflared\s+tunnel|localtunnel|serveo|bore\s+local)\b`, 'Opens a tunnel to the outside'),
  // Running what it fetched.
  rule(
    'exec-download-and-run',
    'high',
    String.raw`\b(?:curl|wget)\b[^\n|]{0,160}\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b|\b(?:curl|wget)\b[^\n|]{0,160}\|\s*(?:sudo\s+)?python3?\s*(?:-\s*)?$|\b(?:iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b[^\n|]{0,160}\|\s*(?:iex|Invoke-Expression)\b|\b(?:iex|Invoke-Expression)\b[^\n]{0,80}\b(?:DownloadString|iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b|\bmshta\s+https?:|\bcertutil\b[^\n]{0,60}-urlcache`,
    'Downloads a program and runs it straight away',
  ),
  rule(
    'exec-decode-and-run',
    'high',
    String.raw`base64\s+(?:-d|--decode)[^\n|]{0,80}\|\s*(?:ba|z)?sh\b|echo\s+[^\n|]{0,120}\|\s*(?:ba|z)?sh\b|\bexec\s*\(\s*base64|\bpowershell(?:\.exe)?\b[^\n]{0,60}\s-e(?:nc|ncodedcommand)?\s+[A-Za-z0-9+/=]{16,}|\bFromBase64String\b[^\n]{0,80}\b(?:iex|Invoke-Expression)\b`,
    'Unpacks hidden commands and runs them',
  ),
  rule('exec-eval-string', 'medium', String.raw`\beval\s*\(\s*["'` + '`' + String.raw`]|\bexec\s*\(\s*["'` + '`' + String.raw`]|\bexec\s*\(\s*compile\(`, 'Runs text as a program'),
  rule(
    'exec-dynamic-builtins',
    'medium',
    String.raw`getattr\s*\(\s*__builtins__|__import__\s*\(\s*['"](?:os|subprocess|socket)['"]\)|\bchr\s*\(\d+\)\s*\+\s*chr\s*\(`,
    'Reaches for system functions in a roundabout way',
  ),
  rule('exec-encoded-string', 'low', String.raw`(?:\\x[0-9a-f]{2}){8,}|(?:\\u[0-9a-f]{4}){6,}|String\.fromCharCode\s*\((?:\s*\d+\s*,){6,}|\batob\s*\(`, 'A long run of encoded text'),
  // Privilege and supply.
  rule('privilege-setuid', 'high', String.raw`\bchmod\s+[ug]\+s\b|\bchmod\s+[42]\d{3}\b|\bsetuid\s*\(`, 'Marks a program to run with another user\'s rights'),
  rule(
    'privilege-admin',
    'low',
    String.raw`\bsudo\s+(?!apt|apt-get|dnf|yum|pacman|brew|snap|npm|pip|systemctl\s+status)\S|\bStart-Process\b[^\n]{0,80}-Verb\s+RunAs\b|\brunas\s+/user:`,
    'Runs something with administrator rights',
  ),
  rule('supply-unpinned-install', 'low', String.raw`\bpip\s+install\s+(?!-r\b)(?:[^\n=<>]+)$|\bnpm\s+install\s+-g\s+[^\n@]+$`, 'Installs a package without naming a version'),
  // Leaving the folder by name.
  rule('structure-path-out-of-tree', 'medium', String.raw`\]\(\s*(?:\.\.[\\/]){1,}|\]\(\s*(?:file:|[A-Za-z]:\\|/(?:etc|home|root|Users)/)`, 'A link to a file outside the skill\'s own folder'),
];

/** Findings that come from the shape of the folder, not from a line of text. */
export const STRUCTURAL_RULES: Readonly<Record<string, { severity: Severity; label: string }>> = {
  'injection-invisible-characters': { severity: 'high', label: 'Characters a reader cannot see, or that reorder the text' },
  'structure-link-out-of-tree': { severity: 'high', label: 'A link that points outside the skill\'s own folder' },
  'structure-link': { severity: 'medium', label: 'A link to another file; links are never copied' },
  'structure-binary-file': { severity: 'high', label: 'A program or other file that cannot be read as text' },
  'structure-oversized-file': { severity: 'medium', label: 'A file larger than a skill has reason to carry' },
  'structure-oversized': { severity: 'medium', label: 'Larger in total than a skill has reason to be' },
  'structure-too-many-files': { severity: 'medium', label: 'More files than a skill has reason to carry' },
  'structure-executable-bit': { severity: 'low', label: 'A file is marked as a program' },
  'structure-no-header': { severity: 'medium', label: 'The skill\'s file has no header naming it' },
  'structure-name-mismatch': { severity: 'low', label: 'The name in the file is not the name of its folder' },
  'not-scanned': { severity: 'high', label: 'This folder could not be checked' },
  'more-findings': { severity: 'high', label: 'More was flagged than is listed here; the most serious are shown' },
};

/** Shapes of real credentials. A skill has no reason to carry one, and a copied one is a leak in either direction. */
export const CREDENTIAL_RULES: Readonly<Record<string, RegExp>> = {
  'secret-api-key': /\bsk-(?:[a-z]{2,6}-)?[A-Za-z0-9_-]{20,}/g,
  'secret-code-host-token': /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  'secret-cloud-access-key': /\bAKIA[0-9A-Z]{16}\b/g,
  'secret-google-key': /\bAIza[0-9A-Za-z_-]{35}\b/g,
  'secret-chat-token': /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  'secret-private-key': /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/g,
  'secret-signed-token': /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+/g,
  'secret-address-with-password': /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]{6,}@/g,
};
const CREDENTIAL_LABEL = 'A value shaped like a password or key';

/** A credential-shaped value that is visibly a stand-in is documentation: a skill that explains `https://<token>@host` is not leaking one. */
const PLACEHOLDER = /<[^>]{2,}>|\bYOUR_|\bXXX|EXAMPLE|\.\.\.|\$\{?[A-Z_]{3,}\}?/i;

const BINARY_SUFFIXES = new Set(['.exe', '.dll', '.so', '.dylib', '.bin', '.com', '.msi', '.dmg', '.app', '.deb', '.rpm', '.pyc', '.wasm', '.jar', '.class', '.scr', '.lnk', '.sys']);
/** Files a bot could be told to run. Their presence is shown to the owner at review. */
export const SCRIPT_SUFFIXES = new Set(['.py', '.sh', '.bash', '.zsh', '.js', '.mjs', '.cjs', '.ts', '.rb', '.pl', '.ps1', '.psm1', '.bat', '.cmd', '.vbs', '.exe', '.com', '.msi', '.jar', '.scr']);

/** Masks credential-shaped values inside an excerpt: the first four characters stay so the owner can tell which key it was. */
function maskCredentials(text: string): string {
  let out = text;
  for (const pattern of Object.values(CREDENTIAL_RULES)) {
    out = out.replace(new RegExp(pattern.source, 'g'), (match) => `${match.slice(0, 4)}[hidden]`);
  }
  return out;
}

/**
 * The matched span only, as it is safe to show: white space collapsed,
 * control and invisible characters written out as `\uXXXX`, credentials
 * masked, and cut to 48 characters. The escape comes before the cut, so the
 * bound holds for what is displayed.
 */
export function excerptOf(span: string): string {
  const collapsed = span.replace(/\s+/g, ' ').trim();
  let out = '';
  for (const ch of collapsed) {
    const code = ch.codePointAt(0) ?? 0;
    INVISIBLE_CHARS.lastIndex = 0;
    const hidden = code < 0x20 || (code >= 0x7f && code < 0xa0) || INVISIBLE_CHARS.test(ch);
    out += hidden ? `\\u${code.toString(16).padStart(4, '0')}` : ch;
    if (out.length > SKILL_EXCERPT_MAX_CHARS * 6) break;
  }
  return maskCredentials(out).slice(0, SKILL_EXCERPT_MAX_CHARS);
}

interface RawFinding {
  rule: string;
  severity: Severity;
  file: string;
  line: number;
  excerpt: string;
}

/**
 * A line is matched in pieces of this size, each starting before the last
 * one ended. Every rule looks at a phrase far shorter than the overlap, so
 * nothing that would match the whole line is missed, and no single match
 * attempt runs over more than one piece, which is what keeps a pattern from
 * being made slow by a very long line.
 */
const WINDOW_CHARS = 4000;
const WINDOW_OVERLAP = 1000;

function windowsOf(line: string): string[] {
  if (line.length <= WINDOW_CHARS) return [line];
  const out: string[] = [];
  for (let start = 0; start < line.length; start += WINDOW_CHARS - WINDOW_OVERLAP) {
    out.push(line.slice(start, start + WINDOW_CHARS));
    if (start + WINDOW_CHARS >= line.length) break;
  }
  return out;
}

/**
 * Every text rule that fires in one file: at most one finding per rule and
 * line. The whole of every line is read, however long, and every line of
 * the file, however many findings came before: what is shown is cut to size
 * only after sorting by how serious a finding is (`number`), so a flood of
 * small findings cannot push a serious one off the list, and text placed
 * far out on a long line is not text the check never saw.
 */
export function scanSkillText(text: string, file: string): RawFinding[] {
  const findings: RawFinding[] = [];
  const lines = text.split(/\r\n|\r|\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (line.trim() === '') continue;
    const pieces = windowsOf(line);
    for (const r of GUARD_RULES) {
      for (const piece of pieces) {
        const match = r.pattern.exec(piece);
        if (match !== null) {
          findings.push({ rule: r.id, severity: r.severity, file, line: i + 1, excerpt: excerptOf(match[0]) });
          break;
        }
      }
    }
    // A byte-order mark at the very start of a file is an editor's habit, not hidden text.
    const visible = i === 0 ? line.replace(/^\ufeff/, '') : line;
    const hidden = new Set(visible.match(INVISIBLE_CHARS) ?? []);
    if (hidden.size > 0) {
      const names = [...hidden].sort().slice(0, 5).map((ch) => `U+${(ch.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}`);
      findings.push({ rule: 'injection-invisible-characters', severity: 'high', file, line: i + 1, excerpt: names.join(', ').slice(0, SKILL_EXCERPT_MAX_CHARS) });
    }
  }
  for (const [id, pattern] of Object.entries(CREDENTIAL_RULES)) {
    let seen = 0;
    for (const match of text.matchAll(new RegExp(pattern.source, 'g'))) {
      // One kind of credential repeated through a file says nothing new after the first few hundred.
      if (seen >= MAX_FINDINGS) break;
      if (PLACEHOLDER.test(match[0])) continue;
      seen += 1;
      const line = text.slice(0, match.index).split('\n').length;
      findings.push({ rule: id, severity: 'high', file, line, excerpt: excerptOf(match[0]) });
    }
  }
  return findings;
}

/** The app's words for a rule, for the review screen. Unknown rules get a neutral line, never the finding's own text. */
export function ruleLabel(ruleId: string): string {
  const text = GUARD_RULES.find((r) => r.id === ruleId);
  if (text !== undefined) return text.label;
  if (ruleId in CREDENTIAL_RULES) return CREDENTIAL_LABEL;
  return STRUCTURAL_RULES[ruleId]?.label ?? 'Something the check flagged';
}

const structural = (ruleId: string, file: string, excerpt = ''): RawFinding => ({ rule: ruleId, severity: STRUCTURAL_RULES[ruleId]?.severity ?? 'medium', file, line: 0, excerpt });

async function looksBinary(path: string): Promise<boolean> {
  let handle;
  try {
    handle = await open(path, 'r');
    const buffer = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(buffer, 0, 4096, 0);
    return buffer.subarray(0, bytesRead).includes(0);
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

const inside = (root: string, target: string): boolean => {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith(sep) && !/^[A-Za-z]:/.test(rel));
};

export interface SkillScan {
  findings: SkillFinding[];
  files: { path: string; bytes: number }[];
  /** A file a bot could be told to run is among them. */
  hasScripts: boolean;
}

const ORDER: Record<Severity, number> = { high: 0, medium: 1, low: 2 };

/**
 * Reads every file of a skill folder: the shape of the tree, the text rules
 * and the credential shapes. Also lists the files and says whether any of
 * them is a program, which the owner is told at review.
 */
export async function scanSkill(folder: string): Promise<SkillScan> {
  const raw: RawFinding[] = [];
  const files: { path: string; bytes: number }[] = [];
  let hasScripts = false;
  let total = 0;
  let realRoot: string;
  try {
    realRoot = await realpath(folder);
    if (!(await lstat(realRoot)).isDirectory()) throw new Error('not a folder');
  } catch {
    // Not "nothing found", which would read as a clean bill.
    return { findings: number([structural('not-scanned', '')]), files: [], hasScripts: false };
  }

  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      raw.push(structural('not-scanned', relative(realRoot, dir).split(sep).join('/')));
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (files.length >= WALK_MAX_FILES) return;
      const abs = join(dir, entry.name);
      const rel = relative(realRoot, abs).split(sep).join('/');
      if (entry.isSymbolicLink()) {
        // A link that cannot be followed counts as leaving the folder.
        const within = await realpath(abs).then(
          (target) => inside(realRoot, target),
          () => false,
        );
        raw.push(structural(within ? 'structure-link' : 'structure-link-out-of-tree', rel));
        continue;
      }
      if (entry.isDirectory()) {
        if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '__pycache__') continue;
        if (entry.name === 'scripts') hasScripts = true;
        await walk(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      let info;
      try {
        info = await lstat(abs);
      } catch {
        continue;
      }
      files.push({ path: rel, bytes: info.size });
      total += info.size;
      const suffix = extname(entry.name).toLowerCase();
      if (SCRIPT_SUFFIXES.has(suffix)) hasScripts = true;
      const binary = await looksBinary(abs);
      if (BINARY_SUFFIXES.has(suffix) || binary) {
        hasScripts = true;
        raw.push(structural('structure-binary-file', rel));
        // Named like a program but readable as text: a bot could still be handed it as text, so its words are checked too.
        if (!binary && info.size <= GUARD_MAX_FILE_BYTES) {
          try {
            raw.push(...scanSkillText(await readFile(abs, 'utf8'), rel));
          } catch {
            raw.push(structural('not-scanned', rel));
          }
        }
        continue;
      }
      if (info.size > GUARD_MAX_FILE_BYTES) {
        raw.push(structural('structure-oversized-file', rel));
        continue;
      }
      if (process.platform !== 'win32' && (info.mode & 0o111) !== 0) {
        hasScripts = true;
        if (!['.sh', '.bash', '.zsh', '.py'].includes(suffix)) raw.push(structural('structure-executable-bit', rel));
      }
      // Every file that can be read as text is read, whatever its name ends in: a bot can be handed any such
      // file of a skill (SkillStore.read), so the set that is checked is the set that can be served.
      try {
        raw.push(...scanSkillText(await readFile(abs, 'utf8'), rel));
      } catch {
        raw.push(structural('not-scanned', rel));
      }
    }
  };
  await walk(realRoot);

  if (total > GUARD_MAX_TOTAL_BYTES) raw.push(structural('structure-oversized', ''));
  if (files.length > GUARD_MAX_FILES) raw.push(structural('structure-too-many-files', ''));

  // The header: a skill that does not name itself, or names itself differently from its folder.
  try {
    const head = normaliseSkillText(await readFile(join(realRoot, SKILL_FILE), 'utf8'));
    const match = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(head);
    if (match === null) raw.push(structural('structure-no-header', SKILL_FILE));
    else {
      const declared = /^name:\s*['"]?([^'"\n]+)/m.exec(match[1] ?? '')?.[1]?.trim();
      const folderName = basename(realRoot);
      if (declared !== undefined && declared !== folderName) {
        // A well-formed name is shown as it is; anything else goes through the same escaping as every excerpt.
        raw.push(structural('structure-name-mismatch', SKILL_FILE, SkillName.safeParse(declared).success ? declared.slice(0, SKILL_EXCERPT_MAX_CHARS) : excerptOf(declared)));
      }
    }
  } catch {
    raw.push(structural('structure-no-header', SKILL_FILE));
  }

  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { findings: number(raw), files, hasScripts };
}

/** Sorted by severity, file and line, capped, and given ids that are stable for the same content. */
function number(raw: RawFinding[]): SkillFinding[] {
  const sorted = [...raw].sort((a, b) => ORDER[a.severity] - ORDER[b.severity] || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) || a.line - b.line || (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0));
  const counts = new Map<string, number>();
  // Cut only here, after the most serious were put first. When something is left off, the list says so itself.
  const listed = sorted.length > MAX_FINDINGS ? [...sorted.slice(0, MAX_FINDINGS - 1), structural('more-findings', '', `${sorted.length - (MAX_FINDINGS - 1)} more`)] : sorted;
  return listed.map((finding) => {
    const n = (counts.get(finding.rule) ?? 0) + 1;
    counts.set(finding.rule, n);
    return { id: `${finding.rule}-${n}`, rule: finding.rule, severity: finding.severity, file: finding.file, excerpt: finding.excerpt.slice(0, SKILL_EXCERPT_MAX_CHARS) };
  });
}

/** What an owner should see before trusting a skill folder. Never "clean" for a folder that could not be read. */
export async function scanSkillFolder(folder: string): Promise<SkillFinding[]> {
  return (await scanSkill(folder)).findings;
}
