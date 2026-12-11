import type { ImportApplyReq, ImportItem, ImportPreview, ImportResult, ImportSourceKind } from '../../../../shared/importer';

/**
 * The decisions behind the "bring your old setup" preview, kept apart from
 * the markup so they can be read and tested on their own. Everything shown
 * comes from another app's folder and is drawn as plain text; nothing here
 * turns any of it into markup, a link or an action.
 */

export const SOURCE_NAMES: Record<ImportSourceKind, string> = { hermes: 'Hermes', openclaw: 'OpenClaw' };

export const IMPORTER_COPY = {
  title: 'Bring a setup over from another app',
  intro: 'If you used Hermes or OpenClaw on this computer, you can bring its assistant across: how it was told to behave, what it remembered, and its skills. You see everything first, and nothing is copied until you say so. The other app’s folder is never changed.',
  none: 'No Hermes or OpenClaw setup was found in the usual places on this computer.',
  chooseTitle: 'Its folder is somewhere else',
  chooseWhy:
    'If the other app keeps its files in a folder of your own choosing, on another drive, or inside Linux on this PC (WSL), choose that folder yourself. It is only read, and you still see everything before anything is copied.',
  chooseWsl:
    'Inside Linux on Windows the folder is under \\\\wsl.localhost\\ followed by the name of your Linux, then home and your Linux user name: for example \\\\wsl.localhost\\Ubuntu\\home\\ada\\.hermes. You can paste such an address into the folder window. Folders whose name starts with a dot are hidden there unless hidden items are shown.',
  choose: (name: string): string => `Choose the ${name} folder\u2026`,
  chooseFailed: 'The folder could not be read.',
  unverified:
    'Good to know: this was built from those apps’ own descriptions of their folders and has not been tried against a real Hermes or OpenClaw setup. If something you expect is missing from the list below, it was not recognised and stays where it is.',
  cardFound: (names: string): string => (names === 'Hermes' || names === 'OpenClaw' ? `I found a ${names} setup on this PC. Bring it across?` : `I found ${names} setups on this PC. Bring one across?`),
  cardHint: 'You see what would come over first. Nothing is copied until you choose.',
  decline: 'No thanks',
  secretsOptIn: 'Also bring the keys I tick',
  secretsWhy:
    'Off unless you switch it on. Only a short list of well-known keys can be brought over (Telegram, OpenRouter, OpenAI, Anthropic). Each one goes straight into the app’s safe: it is never shown, and no bot is given it. Sign-ins for other companies’ own apps are never brought over.',
  leftBehind: 'Left where it is',
  leftBehindWhy: 'These stay in the other app’s folder and are not copied.',
  botName: 'Name for the new bot',
  apply: 'Bring these across',
  nothingTicked: 'Tick at least one thing to bring across.',
  botNote: 'The new bot starts with no tools, no internet and no keys. You choose what it may use under Bots. Skills arrive switched off and wait for your review under Web and add-ons, in the Skills section.',
  exportTitle: 'Take a bot with you',
  exportWhy: 'Saves a bot’s instructions, memory and the skills it came with as plain files in a folder you choose. No key or password is put in the copy.',
} as const;

/** What the button for one found setup says: the app, and where it was found when that is not the usual place. */
export function sourceButtonText(source: { kind: ImportSourceKind; label?: string }): string {
  return source.label !== undefined && source.label !== '' ? `Show me what is in ${SOURCE_NAMES[source.kind]} (${source.label})` : `Show me what is in ${SOURCE_NAMES[source.kind]}`;
}

export const KIND_TITLES: Record<ImportItem['kind'], string> = {
  persona: 'How it was told to behave',
  memory: 'What it remembered',
  instructions: 'Instructions for its folder',
  skill: 'Skills',
  allowlist: 'Commands the other app ran without asking',
  messaging: 'Messaging',
  secret: 'Keys and sign-ins',
  'left-behind': IMPORTER_COPY.leftBehind,
};

/** The order the groups are shown in: what comes across first, what stays last. */
export const KIND_ORDER: readonly ImportItem['kind'][] = ['persona', 'memory', 'instructions', 'skill', 'secret', 'allowlist', 'messaging', 'left-behind'];

export interface Selection {
  /** Ids of ticked items. */
  ticked: ReadonlySet<string>;
  importSecrets: boolean;
  botName: string;
}

/** What is ticked when the preview opens: what the app offers by default. Never a secret. */
export function initialSelection(preview: ImportPreview): Selection {
  return {
    ticked: new Set(preview.items.filter((item) => item.importable && item.defaultOn && item.kind !== 'secret').map((item) => item.id)),
    importSecrets: false,
    botName: SOURCE_NAMES[preview.kind],
  };
}

export function toggled(selection: Selection, item: Pick<ImportItem, 'id' | 'importable'>, on: boolean): Selection {
  if (!item.importable) return selection;
  const ticked = new Set(selection.ticked);
  if (on) ticked.add(item.id);
  else ticked.delete(item.id);
  return { ...selection, ticked };
}

/** Switching the keys off unticks every key, so nothing stays ticked out of sight. */
export function withSecrets(selection: Selection, preview: ImportPreview, on: boolean): Selection {
  if (on) return { ...selection, importSecrets: true };
  const secrets = new Set(preview.items.filter((item) => item.kind === 'secret').map((item) => item.id));
  return { ...selection, importSecrets: false, ticked: new Set([...selection.ticked].filter((id) => !secrets.has(id))) };
}

/** Whether an item's box can be ticked right now. A key can only be ticked once the keys switch is on. */
export function canTick(item: ImportItem, selection: Pick<Selection, 'importSecrets'>): boolean {
  return item.importable && (item.kind !== 'secret' || selection.importSecrets);
}

/** The request for what is ticked, or the reason there is nothing to send. */
export function applyRequest(preview: ImportPreview, selection: Selection): { ok: true; req: ImportApplyReq } | { ok: false; error: string } {
  const itemIds = preview.items.filter((item) => selection.ticked.has(item.id) && canTick(item, selection)).map((item) => item.id);
  if (itemIds.length === 0) return { ok: false, error: IMPORTER_COPY.nothingTicked };
  const botName = selection.botName.trim().slice(0, 80);
  if (botName === '') return { ok: false, error: 'Give the new bot a name.' };
  return { ok: true, req: { previewId: preview.previewId, itemIds, importSecrets: selection.importSecrets, botName } };
}

export function grouped(preview: ImportPreview): { kind: ImportItem['kind']; items: ImportItem[] }[] {
  return KIND_ORDER.map((kind) => ({ kind, items: preview.items.filter((item) => item.kind === kind) })).filter((group) => group.items.length > 0);
}

export function sizeWords(bytes: number): string {
  if (bytes <= 0) return '';
  return bytes < 1024 ? `${bytes} bytes` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** What happened, in the owner's words: what came across and, by name, what did not and why. */
export function resultLines(preview: ImportPreview, result: ImportResult): { headline: string; skipped: { name: string; why: string }[] } {
  const nameOf = (id: string): string => preview.items.find((item) => item.id === id)?.name ?? id;
  return {
    headline: result.message ?? (result.ok ? 'Done.' : 'Nothing was brought over.'),
    skipped: result.skipped.map((skip) => ({ name: nameOf(skip.id), why: skip.why })),
  };
}

/** The names of the setups that were found, for the card: "Hermes", "OpenClaw", or "Hermes and OpenClaw". */
export function foundNames(kinds: readonly ImportSourceKind[]): string {
  return kinds.map((kind) => SOURCE_NAMES[kind]).join(' and ');
}
