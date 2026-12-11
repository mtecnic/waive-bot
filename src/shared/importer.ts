import { z } from 'zod';
import { OpaqueId } from './ids';

/**
 * Contract for bringing a setup over from another assistant app (Hermes or
 * OpenClaw). The folder is read by the main process and never by the page;
 * the owner sees a preview and ticks what to bring. Everything in the folder
 * is untrusted: an imported skill starts quarantined, an imported allowlist
 * is shown and never applied by itself, and nothing imported grants a bot a
 * tool or a secret.
 */
export const ImportSourceKind = z.enum(['hermes', 'openclaw']);
export type ImportSourceKind = z.infer<typeof ImportSourceKind>;

export interface ImportSource {
  kind: ImportSourceKind;
  path: string;
  found: boolean;
  /**
   * Set for a setup found somewhere other than the app's usual folder: inside a Linux installation on this PC
   * (WSL). The page hands it back to open that preview; it never names a path itself.
   */
  id?: string;
  /** With `id`: where it was found, in plain words ("Ubuntu, Linux on this PC, user ada"). */
  label?: string;
}

/** The answer to "let me choose the folder myself". */
export type ImportChooseResult =
  | { ok: true; preview: ImportPreview }
  /** 'cancelled': the folder window was closed. 'not-a-folder': what was chosen is gone or is no folder. 'nothing-found': nothing in it was recognised. */
  | { ok: false; reason: 'cancelled' | 'not-a-folder' | 'nothing-found'; message?: string };

export type ImportItemKind = 'persona' | 'memory' | 'instructions' | 'skill' | 'allowlist' | 'messaging' | 'secret' | 'left-behind';

export interface ImportItem {
  id: string;
  kind: ImportItemKind;
  name: string;
  /** Plain words: what it is and what bringing it over does. Never a secret's value. */
  detail: string;
  bytes: number;
  importable: boolean;
  defaultOn: boolean;
  note?: string;
}

export interface ImportPreview {
  kind: ImportSourceKind;
  path: string;
  items: ImportItem[];
  /** Names the preview main is holding. Applying refers to it, so the page cannot substitute other content. */
  previewId: string;
}

export const ImportApplyReq = z.object({
  previewId: OpaqueId,
  itemIds: z.array(z.string().min(1).max(200)).max(500),
  /** Secrets are brought over only when the owner ticks this, and only the named kinds below. */
  importSecrets: z.boolean(),
  botName: z.string().trim().min(1).max(80),
});
export type ImportApplyReq = z.infer<typeof ImportApplyReq>;

export interface ImportResult {
  ok: boolean;
  imported: string[];
  skipped: { id: string; why: string }[];
  botId?: string;
  message?: string;
}

/** The only secrets an import may bring over, by the name they have in the other app's files. */
export const IMPORT_SECRET_ALLOWLIST: readonly string[] = ['TELEGRAM_BOT_TOKEN', 'OPENROUTER_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'ELEVENLABS_API_KEY'];

/**
 * Never brought over, whatever is ticked: sign-in tokens of other vendors'
 * own apps. They were issued to that app, for that app.
 */
export const IMPORT_NEVER: readonly RegExp[] = [/^CLAUDE_(CODE_)?OAUTH/i, /^ANTHROPIC_(AUTH|OAUTH)_TOKEN$/i, /^GEMINI_(OAUTH|CLI)_/i, /^GOOGLE_(OAUTH|APPLICATION_CREDENTIALS)/i, /oauth.*(refresh|access)_?token/i];

/** Whether a secret of this name may be offered for import at all. */
export function importableSecretName(name: string): boolean {
  return IMPORT_SECRET_ALLOWLIST.includes(name) && !IMPORT_NEVER.some((pattern) => pattern.test(name));
}
