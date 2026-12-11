/**
 * The security-mail filter (E11, SEC15).
 *
 * One-time codes, password resets, sign-in links and account security
 * alerts are the mail an attacker most wants a bot to read or forward. They
 * are recognised here by fixed rules, before any model sees anything, and a
 * message that matches is withheld: never read, summarised or indexed for a
 * bot. The owner still sees it, marked as kept from bots.
 *
 * The rules are data. Each has an id, shown to the owner and written to the
 * audit log, so a wrongly withheld message can be traced to the rule that
 * caught it. Phrases cover English and the common German, French and
 * Spanish wordings. Text is compared without accents and in lower case, so
 * the patterns are written that way.
 *
 * This is a deterministic net, not a classifier: it errs towards
 * withholding, and a filter that fails on a message withholds it.
 *
 * What it does NOT withhold, since the first week of real mail: a message
 * that merely talks about such things. A customer who writes "I never got my
 * verification code", a colleague who mentions that he changed his password,
 * a reply in a thread about a login problem. Security mail is sent by a
 * machine and carries the thing itself: a code, or a link to press. So
 *  - a phrase in the BODY counts only together with such a sign: a code or
 *    a link; for an alert also a sender address that is plainly a machine's,
 *    or words that speak to the reader about the reader's own account
 *    ("your password was changed"), which is how an alert without a link
 *    is written and how a colleague's remark is not;
 *  - a phrase in the SUBJECT counts as before, except on a reply or a
 *    forward ("Re:", "Fwd:", "AW:" ...), which no account system sends;
 *  - an address like security@ or login@ counts only together with any of
 *    the above, not by its name alone.
 * A message that is held anyway can be released by the owner from the Mail
 * page; that is recorded in the activity log with the rule that held it.
 */
import type { MailAddress } from '../../shared/mail';

export type SecurityMailKind = 'one-time-code' | 'password-reset' | 'sign-in-link' | 'security-alert' | 'security-sender';

export interface PrefilterRule {
  id: string;
  kind: SecurityMailKind;
  /** Matched against the subject line. */
  subject?: RegExp;
  /** Matched against the opening of the body (see LEAD_CHARS). */
  body?: RegExp;
  /** Matched against the part of the sender's address before the @. */
  senderLocal?: RegExp;
  /** When set, a body match only counts if this also matches the body: a code phrase needs a code next to it. */
  bodyAlso?: RegExp;
  /** A code written in digits close to the phrase. Used by the needs below that speak of a code. */
  codeNear?: RegExp;
  /**
   * What else the message must show before a body or sender match counts:
   * - 'code': a code in digits close to the phrase (`codeNear`);
   * - 'link': a link in the message;
   * - 'link-or-code': either;
   * - 'alert-sign': a link, a sender address that is plainly a machine's (no-reply@, alerts@ ...), or words
   *   that speak to the reader about the reader's own account;
   * - 'any-sign': any of the above, or any of the security phrases in the subject or the opening of the body.
   */
  needs?: 'code' | 'link' | 'link-or-code' | 'alert-sign' | 'any-sign';
}

/**
 * How much of the body the phrase rules look at. Security mail says what it
 * is at the top; an ordinary message whose footer says "forgot your
 * password? reset it here" must not be withheld for it.
 */
export const LEAD_CHARS = 1500;
/** The filter never reads more than this of one message. */
const MAX_CHARS = 20_000;

/** A code as these messages write one: 4 to 8 digits, possibly in two groups, or a short mixed token on a line of its own. */
const CODE = String.raw`(?:\b\d{4,8}\b|\b\d{3}[ -]\d{3}\b|\b[a-z]-\d{4,8}\b|(?:^|\n)\s*[a-z0-9]{6,10}\s*(?:\n|$))`;
/** The same without the "short word on a line of its own" form, which a name under a letter also has. */
const DIGIT_CODE = String.raw`(?:\b\d{4,8}\b|\b\d{3}[ -]\d{3}\b|\b[a-z]-\d{4,8}\b)`;
/** A code in digits shortly after the phrase, or shortly before it. */
const near = (words: string): RegExp => new RegExp(`(?:${words})[^]{0,240}?${DIGIT_CODE}|${DIGIT_CODE}[^]{0,120}?(?:${words})`, 'i');
const CODE_WORDS =
  String.raw`(?:verification|verify|security|confirmation|login|log-in|sign-in|signin|one-time|single-use|authentication|access|otp|2fa|two-factor|two-step)` +
  String.raw`[ -]?(?:pass)?(?:code|pin)|passcode|one[- ]time (?:pass(?:word|code)|pin)|\botp\b|` +
  // German
  String.raw`(?:bestatigungs|sicherheits|verifizierungs|anmelde|einmal|zugangs|freischalt|authentifizierungs|prufungs?)(?:-| )?code|einmal(?:-| )?(?:passwort|kennwort)|` +
  // French
  String.raw`code (?:de |d')(?:verification|securite|confirmation|connexion|validation|authentification|acces)|code a usage unique|mot de passe a usage unique|` +
  // Spanish
  String.raw`codigo (?:de )?(?:verificacion|seguridad|confirmacion|acceso|inicio de sesion|autenticacion|validacion)|codigo de un solo uso|contrasena de un solo uso|clave de un solo uso`;

const RESET_WORDS =
  String.raw`(?:reset|recover|change|update|choose|create|set)(?:ting)? (?:your |a |the |my )?(?:new )?(?:account )?pass(?:word|code)|pass(?:word|code) (?:reset|recovery|change)|forgot(?:ten)? (?:your |my )?password|new password request|` +
  String.raw`(?:passwort|kennwort)(?: |-)?(?:zurucksetz|andern|vergessen|ruckset|wiederherstell|neu (?:setzen|vergeben|festlegen))|(?:passwort|kennwort)\w* (?:zurucksetzen|andern|vergessen|neu (?:setzen|vergeben|festlegen)|wiederherstellen)|neues (?:passwort|kennwort)|zurucksetzen (?:ihres|deines|des) (?:passworts|kennworts)|` +
  String.raw`reinitialis\w+ (?:de )?(?:votre |ton |le |du )?mot de passe|mot de passe oublie|(?:changer|modifier|changement|modification|definir|choisir)\w* (?:de |du )?(?:votre |ton |un |le )?(?:nouveau )?mot de passe|nouveau mot de passe|` +
  String.raw`(?:restablec|recuper|cambi|reestablec)\w+ (?:de )?(?:tu |su |la |una )?(?:nueva )?contrasena|olvid\w+ (?:tu |su |la )?contrasena|nueva contrasena|restablecimiento de (?:la )?contrasena`;

const LINK_WORDS =
  String.raw`magic link|(?:sign|log)[- ]?in link|login link|link to (?:sign|log) in|(?:click|tap|use|follow) (?:here|the (?:link|button)|this link|below)[^.\n]{0,60} to (?:sign|log) in|(?:confirm|verify|validate|activate) (?:your |this |my )?(?:e-?mail(?: address)?|account|identity|sign[- ]in|login|device)|e-?mail (?:verification|confirmation)|account (?:activation|verification)|finish signing in|sign in to (?:your account|continue) (?:with|using) (?:this|the) (?:link|button)|` +
  String.raw`anmeldelink|login-link|(?:bestatigen|verifizieren|aktivieren) sie (?:ihre|ihr|bitte ihre|bitte ihr) (?:e-?mail(?:-adresse)?|konto|identitat|anmeldung)|(?:e-?mail(?:-adresse)?|konto) (?:bestatigen|verifizieren|aktivieren)|bestatige deine (?:e-?mail(?:-adresse)?|anmeldung)|link (?:zum|zur) (?:anmelden|einloggen|anmeldung)|` +
  String.raw`lien de connexion|lien magique|(?:confirme[zr]|verifie[zr]|valide[zr]|active[zr]) (?:votre|ton) (?:adresse (?:e-?mail|mail|electronique|de messagerie)|e-?mail|compte|identite|connexion)|(?:confirmation|verification) de (?:votre |ton )?(?:adresse (?:e-?mail|mail|electronique)|e-?mail|compte)|` +
  String.raw`enlace (?:de|para) (?:inicio de sesion|iniciar sesion|acceso)|enlace magico|(?:confirm|verific|valid|activ)\w+ (?:tu|su) (?:correo(?: electronico)?|direccion de correo|e-?mail|cuenta|identidad)|(?:confirmacion|verificacion) de (?:tu |su )?(?:correo|cuenta|direccion de correo)`;

const ALERT_WORDS =
  String.raw`security (?:alert|notice|notification|warning)|new (?:sign|log)[- ]?in|new login|new device (?:sign|log|was|has|added)|(?:sign|log)(?:ged|ed)?[- ]?in (?:from|on|to|attempt)[^.\n]{0,40}(?:new|unrecogni[sz]ed|unknown) (?:device|browser|location)|(?:unusual|suspicious|unrecogni[sz]ed) (?:sign[- ]?in|log[- ]?in|login|activity|attempt|device)|(?:sign[- ]?in|login) attempt (?:was )?(?:blocked|prevented|detected)|` +
  String.raw`(?:your|the) (?:account )?password (?:was|has been) (?:changed|reset|updated)|password changed|(?:two[- ]factor|2[- ]?step|two[- ]step|multi[- ]factor) (?:authentication|verification) (?:was|has been|is now) (?:turned |switched )?(?:on|off|enabled|disabled|removed|added)|recovery (?:e-?mail|phone|code)s? (?:was|were|has been|have been) (?:changed|added|removed|generated)|was this you|if this (?:was not|wasn't) you|account (?:has been |was )?(?:locked|suspended|compromised)|` +
  String.raw`sicherheits(?:warnung|hinweis|benachrichtigung|meldung)|neue anmeldung|neuer login|neues gerat|(?:ungewohnliche|verdachtige) (?:anmeldung|aktivitat|anmeldeaktivitat|anmeldeversuch)|anmeldeversuch (?:wurde )?(?:blockiert|verhindert|erkannt)|(?:ihr|dein) (?:passwort|kennwort) wurde (?:geandert|zuruckgesetzt)|waren sie das|warst du das|konto (?:wurde )?(?:gesperrt|vorubergehend gesperrt)|` +
  String.raw`alerte de securite|nouvelle connexion|nouvel appareil|(?:activite|connexion|tentative de connexion) (?:inhabituelle|suspecte)|tentative de connexion (?:bloquee|detectee)|votre mot de passe a ete (?:modifie|change|reinitialise)|etait-ce (?:bien )?vous|compte (?:a ete )?(?:bloque|suspendu|verrouille)|` +
  String.raw`alerta de seguridad|nuevo inicio de sesion|nuevo dispositivo|(?:actividad|inicio de sesion|intento de inicio de sesion) (?:inusual|sospechos[ao])|intento de inicio de sesion (?:bloqueado|detectado)|(?:tu|su) contrasena (?:ha sido|fue) (?:cambiada|modificada|restablecida)|has sido tu|fuiste tu|cuenta (?:ha sido |fue )?(?:bloqueada|suspendida)`;

const DO_NOT_SHARE = String.raw`(?:do not|don't|never|niemals|nicht|ne (?:le )?partagez|no compartas?) (?:share|weiter|geben|partagez|compart)[^.\n]{0,40}(?:code|codigo|pin)`;

const re = (source: string): RegExp => new RegExp(source, 'i');

/** The rule table. Order matters only for which id is reported when several match. */
export const PREFILTER_RULES: readonly PrefilterRule[] = [
  { id: 'code-subject', kind: 'one-time-code', subject: re(CODE_WORDS) },
  { id: 'code-subject-number', kind: 'one-time-code', subject: re(String.raw`\b\d{4,8}\b[^\n]{0,40}\b(?:is|ist|est|es) (?:your|ihr|dein|votre|tu|su)\b[^\n]{0,30}\b(?:code|codigo|pin)\b`) },
  { id: 'code-body', kind: 'one-time-code', body: re(CODE_WORDS), bodyAlso: re(`(?:${CODE_WORDS})[^]{0,240}?${CODE}|${CODE}[^]{0,120}?(?:${CODE_WORDS})`) },
  {
    id: 'code-body-yours',
    kind: 'one-time-code',
    body: re(
      String.raw`(?:your|ihr|dein|votre|tu|su) (?:\w+ ){0,2}(?:code|codigo|pin)\b[^\n]{0,40}(?::|\bis\b|\bist\b|\blautet\b|\best\b|\bes\b)\s*\n?\s*(?:\d{4,8}\b|\d{3}[ -]\d{3}\b)`,
    ),
  },
  {
    // "Never share this code" is what such a message says under the code; without a code it is advice, in any mail.
    id: 'code-body-do-not-share',
    kind: 'one-time-code',
    body: re(DO_NOT_SHARE),
    codeNear: near(DO_NOT_SHARE),
    needs: 'code',
  },
  { id: 'reset-subject', kind: 'password-reset', subject: re(RESET_WORDS) },
  { id: 'reset-body', kind: 'password-reset', body: re(RESET_WORDS), codeNear: near(RESET_WORDS), needs: 'link-or-code' },
  { id: 'link-subject', kind: 'sign-in-link', subject: re(LINK_WORDS) },
  { id: 'link-body', kind: 'sign-in-link', body: re(LINK_WORDS), needs: 'link' },
  { id: 'alert-subject', kind: 'security-alert', subject: re(ALERT_WORDS) },
  { id: 'alert-body', kind: 'security-alert', body: re(ALERT_WORDS), needs: 'alert-sign' },
  {
    id: 'security-sender',
    kind: 'security-sender',
    needs: 'any-sign',
    senderLocal: /^(?:security|account-?security|account-?protection|accountprotection|verify|verification|login|signin|sign-in|auth|authentication|password|passwort|otp|2fa|mfa|identity|id-?verify|no-?reply-?(?:security|accounts?|verify|login|auth)|accounts?-?no-?reply|sicherheit|securite|seguridad)(?:[-_.+].*)?$/i,
  },
];

/** Lower case, no accents, plain spaces: so one pattern covers "Bestätigungscode" and "BESTATIGUNGSCODE". */
export function normaliseForFilter(text: string): string {
  return text
    .slice(0, MAX_CHARS)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u00df/g, 'ss')
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(/[\u2010-\u2015]/g, '-')
    .replace(/[ \t\u00a0\u200b-\u200f\u2060\ufeff]+/g, ' ')
    .replace(/\r\n?/g, '\n')
    .toLowerCase();
}

export interface PrefilterInput {
  from: MailAddress;
  subject: string;
  /** All the text the message carries (plain part and the text of its HTML part). */
  text: string;
  /** Whether the message carries a link (the sanitiser's list of links is not empty). A web address written out in the text counts too. */
  hasLink?: boolean;
}

/** "Re:", "Fwd:", "AW:", "WG:", "TR:", "RV:" and their relatives, once or several times: a person answering or passing something on. */
const REPLY_PREFIX = /^\s*(?:(?:re|aw|antw|fw|fwd|wg|tr|rv|res|sv|vs|rif)\s*(?:\[\d+\])?\s*:\s*)+/i;

/** A sender address that is plainly a machine's. */
const MACHINE_SENDER = /(?:^|[-_.+])(?:no-?reply|do-?not-?reply|donotreply|noreply|notifications?|notify|alerts?|accounts?|security|mailer|system|auto(?:mated|mailer)?|ne-?pas-?repondre|nicht-?antworten|no-?responder)(?:$|[-_.+])/i;

/** Words that speak to the reader about the reader's own account: "your account", "Ihr Konto", "votre mot de passe", "tu cuenta". */
const ADDRESSED = re(
  String.raw`\b(?:your|ihr(?:e[mnrs]?)?|dein(?:e[mnrs]?)?|votre|vos|ton|tu|su)\b[^.\n]{0,30}\b(?:account|password|passcode|profile|login|sign-in|identity|konto|passwort|kennwort|profil|anmeldung|compte|mot de passe|connexion|identite|cuenta|contrasena|perfil|identidad)\b`,
);

const ANY_PHRASE = re(`${CODE_WORDS}|${RESET_WORDS}|${LINK_WORDS}|${ALERT_WORDS}`);
const ANY_CODE = re(DIGIT_CODE);
const WRITTEN_LINK = /\bhttps?:\/\/[^\s<>"']{4,}/i;

export type PrefilterVerdict = { withheld: false } | { withheld: true; ruleId: string; kind: SecurityMailKind | 'filter-error' };

/** Applies the table. Throws only on a programming error; callers use `prefilter`, which turns that into "withheld". */
export function matchRules(input: PrefilterInput, rules: readonly PrefilterRule[] = PREFILTER_RULES): PrefilterVerdict {
  const subject = normaliseForFilter(input.subject).replace(/\n/g, ' ');
  const body = normaliseForFilter(input.text);
  const lead = body.slice(0, LEAD_CHARS);
  const local = (input.from.address.split('@')[0] ?? '').toLowerCase();
  // A reply or a forward is a person writing. Its subject repeats whatever the thread is about, and its sender's
  // address says nothing; only what the body itself carries counts.
  const conversation = REPLY_PREFIX.test(subject);
  const link = input.hasLink === true || WRITTEN_LINK.test(body);
  const machine = local !== '' && MACHINE_SENDER.test(local);
  const shown = (rule: PrefilterRule): boolean => {
    const codeNear = rule.codeNear !== undefined && rule.codeNear.test(lead);
    switch (rule.needs) {
      case undefined:
        return true;
      case 'code':
        return codeNear;
      case 'link':
        return link;
      case 'link-or-code':
        return link || codeNear;
      case 'alert-sign':
        return link || machine || ADDRESSED.test(lead);
      case 'any-sign':
        return link || ANY_CODE.test(lead) || ADDRESSED.test(subject) || ADDRESSED.test(lead) || ANY_PHRASE.test(subject) || ANY_PHRASE.test(lead);
    }
  };
  for (const rule of rules) {
    if (rule.subject !== undefined && !conversation && rule.subject.test(subject)) return { withheld: true, ruleId: rule.id, kind: rule.kind };
    if (rule.senderLocal !== undefined && !conversation && local !== '' && rule.senderLocal.test(local) && shown(rule)) return { withheld: true, ruleId: rule.id, kind: rule.kind };
    if (rule.body !== undefined && rule.body.test(lead) && (rule.bodyAlso === undefined || rule.bodyAlso.test(lead)) && shown(rule)) {
      return { withheld: true, ruleId: rule.id, kind: rule.kind };
    }
  }
  return { withheld: false };
}

/** The rule id recorded when the filter itself failed on a message. */
export const FILTER_ERROR_RULE = 'filter-error';

/**
 * The verdict for one message. Never throws: a message the filter could not
 * judge is withheld, because the alternative is handing a model something
 * nobody checked.
 */
export function prefilter(input: PrefilterInput, rules: readonly PrefilterRule[] = PREFILTER_RULES): PrefilterVerdict {
  try {
    return matchRules(input, rules);
  } catch {
    return { withheld: true, ruleId: FILTER_ERROR_RULE, kind: 'filter-error' };
  }
}

const KIND_WORDS: Readonly<Record<SecurityMailKind | 'filter-error', string>> = {
  'one-time-code': 'It looks like a one-time code.',
  'password-reset': 'It looks like a password reset.',
  'sign-in-link': 'It looks like a sign-in or confirmation link.',
  'security-alert': 'It looks like an account security alert.',
  'security-sender': 'It comes from an address used for account security.',
  'filter-error': 'It could not be checked, so it is kept from bots to be safe.',
};

/** One plain sentence for the owner saying why a message is kept from bots. */
export function withheldReason(ruleId: string): string {
  const kind = ruleId === FILTER_ERROR_RULE ? 'filter-error' : PREFILTER_RULES.find((rule) => rule.id === ruleId)?.kind;
  return kind === undefined ? 'It looks like account security mail.' : KIND_WORDS[kind];
}
