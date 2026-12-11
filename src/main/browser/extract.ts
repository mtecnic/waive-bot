import { z } from 'zod';
import { BROWSER_MAX_FIELDS, BROWSER_MAX_LINKS, BROWSER_TEXT_MAX_CHARS } from '../../shared/browser';
import type { BrowserSnapshot } from '../../shared/browser';
import { hostKey } from './addressRules';

/**
 * Reading a page, and acting on it, through fixed scripts.
 *
 * The scripts below are constants of this file. Nothing a model, a page or
 * the agent host says ever becomes script text: a command carries a number,
 * and the text to type is passed as a JSON string literal. They run in an
 * isolated world, so the page's own scripts cannot replace the functions
 * they use; what they return is still made of the page's strings, so it is
 * checked with a schema and cut to size here, in the main process, as if
 * the page had written the answer itself.
 */

/** The JavaScript world the scripts run in, apart from the page's own. Any id above 0 that nothing else uses. */
export const ISOLATED_WORLD_ID = 1077;

const TEXT_TAKEN = BROWSER_TEXT_MAX_CHARS * 4;
const LINKS_TAKEN = 300;
const LINK_TEXT_MAX = 100;
const FIELD_LABEL_MAX = 120;
const TITLE_MAX = 200;
const HREF_MAX = 2048;

/**
 * Shared by the read and the type script, so "field 3" is found the same
 * way both times: fields a person could type into, in page order. Password,
 * hidden and file fields are never listed: a bot is not handed a password
 * box, and a file field would name a file on this computer.
 */
const FIELDS_FN = `
function visible(el) {
  var st = window.getComputedStyle(el);
  if (!st || st.display === 'none' || st.visibility === 'hidden') return false;
  var r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}
function labelOf(el) {
  var parts = [];
  try {
    if (el.labels) for (var i = 0; i < el.labels.length && i < 2; i++) parts.push(String(el.labels[i].innerText || ''));
  } catch (e) {}
  parts.push(String(el.getAttribute('aria-label') || ''), String(el.getAttribute('placeholder') || ''), String(el.getAttribute('name') || ''), String(el.getAttribute('title') || ''));
  for (var j = 0; j < parts.length; j++) { var t = parts[j].replace(/\\s+/g, ' ').trim(); if (t) return t.slice(0, 200); }
  return '';
}
var TEXT_TYPES = { text: 1, email: 1, search: 1, number: 1, tel: 1, url: 1, date: 1, time: 1, month: 1, week: 1, 'datetime-local': 1 };
function kindOf(el) {
  var tag = String(el.tagName || '').toLowerCase();
  if (tag === 'textarea') return 'textarea';
  if (tag === 'select') return 'select';
  if (tag !== 'input') return null;
  var type = String(el.getAttribute('type') || 'text').toLowerCase();
  return TEXT_TYPES[type] === 1 ? type : null;
}
function fields() {
  var out = [];
  var all = document.querySelectorAll('input, textarea, select');
  for (var i = 0; i < all.length && out.length < ${BROWSER_MAX_FIELDS}; i++) {
    var el = all[i];
    var kind = kindOf(el);
    if (kind === null || el.disabled || el.readOnly || !visible(el)) continue;
    var label = labelOf(el);
    if (kind === 'select') {
      // A list of choices: its label often swallows the choices' own words. Say them once, as choices.
      var own = String(el.innerText || '').replace(/\\s+/g, ' ').trim();
      if (own && label.indexOf(own) >= 0) label = label.replace(own, '').trim();
      var choices = [];
      for (var o = 0; o < el.options.length && o < 8; o++) choices.push(String(el.options[o].text || '').replace(/\\s+/g, ' ').trim().slice(0, 30));
      label = (label + ' (choices: ' + choices.join(', ') + (el.options.length > 8 ? ', ...' : '') + ')').trim().slice(0, 200);
    }
    out.push({ el: el, kind: kind, label: label });
  }
  return out;
}
`;

/** Returns what `PageRead` describes. */
export const READ_SCRIPT = `(() => {
${FIELDS_FN}
  var root = null;
  var candidates = document.querySelectorAll('main, article, [role="main"]');
  for (var c = 0; c < candidates.length && c < 20; c++) {
    var len = String(candidates[c].innerText || '').trim().length;
    // The longest of them, and only when it really holds the page: a "main" with one line in it is decoration.
    if (len >= 200 && (root === null || len > root.len)) root = { el: candidates[c], len: len };
  }
  var body = document.body;
  var text = root !== null ? String(root.el.innerText || '') : body ? String(body.innerText || '') : '';
  var links = [];
  var anchors = document.querySelectorAll('a[href]');
  for (var i = 0; i < anchors.length && links.length < ${LINKS_TAKEN}; i++) {
    var a = anchors[i];
    var href = String(a.href || '');
    if (href.length > ${HREF_MAX} || !/^https?:/i.test(href) || !visible(a)) continue;
    var label = String(a.innerText || a.getAttribute('aria-label') || a.getAttribute('title') || '').replace(/\\s+/g, ' ').trim();
    if (!label) continue;
    links.push({ text: label.slice(0, 400), href: href });
  }
  var password = false;
  var pw = document.querySelectorAll('input[type="password"]');
  for (var p = 0; p < pw.length && p < 20; p++) if (visible(pw[p])) password = true;
  var captcha = false;
  var frames = document.querySelectorAll('iframe[src], script[src]');
  for (var f = 0; f < frames.length && f < 200; f++) {
    if (/recaptcha|hcaptcha|challenges\\.cloudflare\\.com|turnstile|arkoselabs|funcaptcha/i.test(String(frames[f].getAttribute('src') || ''))) captcha = true;
  }
  if (document.querySelector('.g-recaptcha, .h-captcha, .cf-turnstile, #challenge-form, [data-sitekey]')) captcha = true;
  return {
    title: String(document.title || '').slice(0, 1000),
    text: text.slice(0, ${TEXT_TAKEN}),
    fromMain: root !== null,
    links: links,
    fields: fields().map(function (x) { return { label: x.label, kind: x.kind }; }),
    password: password,
    captcha: captcha,
  };
})()`;

/**
 * Types into the numbered field. `label` is what the last reading called
 * that field: when the page has changed underneath, nothing is typed.
 */
export function typeScript(field: number, label: string, text: string, submit: boolean): string {
  // JSON string literals are valid JavaScript literals; nothing of `text` or `label` is ever read as code.
  return `(() => {
${FIELDS_FN}
  var list = fields();
  var item = list[${Math.floor(field) - 1}];
  if (!item) return { ok: false, why: 'missing' };
  if (item.label !== ${JSON.stringify(label)}) return { ok: false, why: 'changed' };
  var el = item.el;
  var text = ${JSON.stringify(text)};
  try { el.focus(); } catch (e) {}
  if (item.kind === 'select') {
    var want = text.replace(/\\s+/g, ' ').trim().toLowerCase();
    var found = -1;
    for (var i = 0; i < el.options.length && i < 2000; i++) {
      var o = el.options[i];
      if (String(o.text || '').replace(/\\s+/g, ' ').trim().toLowerCase() === want || String(o.value || '').toLowerCase() === want) { found = i; break; }
    }
    if (found < 0) return { ok: false, why: 'no-option' };
    el.selectedIndex = found;
  } else {
    var proto = item.kind === 'textarea' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    var setter = Object.getOwnPropertyDescriptor(proto, 'value');
    if (setter && setter.set) setter.set.call(el, text); else el.value = text;
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  var submitted = false;
  if (${submit ? 'true' : 'false'}) {
    if (el.form) {
      if (typeof el.form.requestSubmit === 'function') el.form.requestSubmit(); else el.form.submit();
      submitted = true;
    } else {
      var init = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
      el.dispatchEvent(new KeyboardEvent('keydown', init));
      el.dispatchEvent(new KeyboardEvent('keypress', init));
      el.dispatchEvent(new KeyboardEvent('keyup', init));
      submitted = true;
    }
  }
  return { ok: true, submitted: submitted };
})()`;
}

export const TypeAnswer = z.union([
  z.object({ ok: z.literal(true), submitted: z.boolean() }),
  z.object({ ok: z.literal(false), why: z.enum(['missing', 'changed', 'no-option']) }),
]);
export type TypeAnswer = z.infer<typeof TypeAnswer>;

/**
 * The shape the read script returns. Deliberately loose about sizes (they
 * are cut below, not refused) and strict about types: an answer of any
 * other shape did not come from the script as written and is thrown away.
 */
export const PageRead = z.object({
  title: z.string(),
  text: z.string(),
  fromMain: z.boolean(),
  links: z.array(z.object({ text: z.string(), href: z.string() })).max(LINKS_TAKEN),
  fields: z.array(z.object({ label: z.string(), kind: z.string() })).max(BROWSER_MAX_FIELDS),
  password: z.boolean(),
  captcha: z.boolean(),
});
export type PageRead = z.infer<typeof PageRead>;

const FIELD_KINDS = new Set(['text', 'email', 'search', 'number', 'tel', 'url', 'date', 'time', 'month', 'week', 'datetime-local', 'textarea', 'select']);

// eslint-disable-next-line no-control-regex -- control characters are exactly what is being removed
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

/** One plain line: no line breaks, no control or direction-changing characters, cut to size. */
export function oneLine(text: string, max: number): string {
  const line = text
    .slice(0, max * 8)
    .replace(CONTROL, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return line.length > max ? line.slice(0, max) : line;
}

/** Page text as paragraphs: control characters out, runs of blank lines and spaces folded. */
export function tidyText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(CONTROL, '')
    .replace(/[ \t\f\v\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Words a sign-in page or a "prove you are human" page shows when nothing else gives it away. */
const WALL_TEXT = /\b(verify (that )?you are (a )?human|are you a robot|complete the captcha|checking your browser|unusual traffic|enable javascript and cookies to continue)\b/i;

export interface ReadPage {
  snapshot: BrowserSnapshot;
  /** The address behind each numbered link, kept in main; a bot is shown only the number, the words and the site. */
  linkTargets: string[];
  /** The label of each numbered field at the time of reading. */
  fieldLabels: string[];
}

/**
 * Turns the read script's answer into what a bot is given. `raw` is treated
 * as hostile: wrong shape is null, and every string is cut and cleaned here
 * whatever the script already did.
 */
export function buildSnapshot(raw: unknown, page: { url: string; status: number }): ReadPage | null {
  const parsed = PageRead.safeParse(raw);
  if (!parsed.success) return null;
  const read = parsed.data;
  const tidy = tidyText(read.text.slice(0, TEXT_TAKEN));
  const truncated = tidy.length > BROWSER_TEXT_MAX_CHARS || read.text.length >= TEXT_TAKEN;
  const text = tidy.slice(0, BROWSER_TEXT_MAX_CHARS);

  const links: BrowserSnapshot['links'] = [];
  const linkTargets: string[] = [];
  const seen = new Set<string>();
  for (const link of read.links) {
    if (links.length >= BROWSER_MAX_LINKS) break;
    if (link.href.length > HREF_MAX) continue;
    let target: URL;
    try {
      target = new URL(link.href);
    } catch {
      continue;
    }
    // Only the web, and no address that carries a login: nothing else is ever followed, so nothing else is listed.
    if ((target.protocol !== 'http:' && target.protocol !== 'https:') || target.username !== '' || target.password !== '') continue;
    const label = oneLine(link.text, LINK_TEXT_MAX);
    if (label === '') continue;
    const key = `${target.href}\n${label.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    linkTargets.push(target.href);
    links.push({ n: links.length + 1, text: label, host: hostKey(target) });
  }

  const fields: BrowserSnapshot['fields'] = [];
  const fieldLabels: string[] = [];
  // Positions are kept even for a field that is not shown under a known kind, so the number means the same thing to the type script.
  read.fields.slice(0, BROWSER_MAX_FIELDS).forEach((field, index) => {
    fieldLabels.push(field.label.slice(0, 200));
    const kind = FIELD_KINDS.has(field.kind) ? field.kind : 'text';
    fields.push({ n: index + 1, label: oneLine(field.label, FIELD_LABEL_MAX) || '(no label)', kind });
  });

  const loginWall = read.password || read.captcha || (tidy.length < 2000 && WALL_TEXT.test(tidy));
  return {
    snapshot: { url: page.url, title: oneLine(read.title, TITLE_MAX), status: page.status, text, truncated, links, fields, loginWall },
    linkTargets,
    fieldLabels,
  };
}
