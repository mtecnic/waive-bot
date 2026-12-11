import type { Settings } from '../../../../shared/settings';
import { VoiceSettings as VoiceSettingsSchema } from '../../../../shared/voice';
import type { VoiceKind } from '../../../../shared/voice';

// The Voice form of Settings, kept free of the page so it can be tested.

export interface HalfForm {
  baseUrl: string;
  flavor: 'auto' | 'openai' | 'simple';
  model: string;
  voice: string;
}

export interface Form {
  enabled: boolean;
  stt: HalfForm;
  tts: HalfForm;
  pushToTalkKey: string;
  quickEnabled: boolean;
  quickAccelerator: string;
}

export function formOf(settings: Settings): Form {
  const half = (kind: VoiceKind): HalfForm => ({
    baseUrl: settings.voice[kind].baseUrl ?? '',
    flavor: settings.voice[kind].flavor,
    model: settings.voice[kind].model ?? '',
    voice: settings.voice[kind].voice ?? '',
  });
  return {
    enabled: settings.voice.enabled,
    stt: half('stt'),
    tts: half('tts'),
    pushToTalkKey: settings.voice.pushToTalkKey,
    quickEnabled: settings.voice.quickEntry.enabled,
    quickAccelerator: settings.voice.quickEntry.accelerator,
  };
}

/** The settings the form describes, or a plain sentence about what is wrong with it. */
export function voiceFromForm(form: Form): { ok: true; voice: Settings['voice'] } | { ok: false; message: string } {
  const half = (h: HalfForm): Record<string, string> => ({
    ...(h.baseUrl.trim() !== '' ? { baseUrl: h.baseUrl.trim() } : {}),
    flavor: h.flavor,
    ...(h.model.trim() !== '' ? { model: h.model.trim() } : {}),
    ...(h.voice.trim() !== '' ? { voice: h.voice.trim() } : {}),
  });
  const parsed = VoiceSettingsSchema.safeParse({
    enabled: form.enabled,
    stt: half(form.stt),
    tts: half(form.tts),
    pushToTalkKey: form.pushToTalkKey.trim(),
    quickEntry: { enabled: form.quickEnabled, accelerator: form.quickAccelerator.trim() },
  });
  if (parsed.success) return { ok: true, voice: parsed.data };
  const where = parsed.error.issues[0]?.path.join('.') ?? '';
  if (where.endsWith('baseUrl')) {
    // Which of the two: the owner may have pressed Test on the other half.
    const which = where.startsWith('stt') ? 'The speech-to-text address' : where.startsWith('tts') ? 'The text-to-speech address' : 'An address';
    return { ok: false, message: `${which} must start with https://, or with http:// for a service on this computer (for example http://127.0.0.1:8000).` };
  }
  if (where.startsWith('pushToTalkKey')) return { ok: false, message: 'The push-to-talk key must be one key, such as F9, optionally with Control, Alt or Shift (for example Control+Shift+K).' };
  if (where.startsWith('quickEntry')) return { ok: false, message: 'The quick-entry shortcut must look like Alt+Space or Control+Shift+K.' };
  return { ok: false, message: 'One of the voice settings is not valid. Check the addresses and names.' };
}

/**
 * What is said after a save. Voice switched on with no address saved changes
 * nothing the owner can see (no talk button, no Read aloud), so "Saved."
 * alone would leave them looking for a button that is not coming.
 */
/**
 * What is said after a save. A shortcut the system refused is the first thing to say (S11): "Saved." alone would
 * be untrue in effect, and until this the owner only heard of it at the next start.
 */
export function afterSaveNote(voice: Settings['voice'], status: { quickEntryProblem?: string } | null): { text: string; error: boolean } {
  const problem = voice.quickEntry.enabled ? status?.quickEntryProblem : undefined;
  if (problem !== undefined && problem.trim() !== '') return { text: `Saved, but the shortcut is not active. ${problem}`, error: true };
  return { text: savedNote(voice), error: false };
}

export function savedNote(voice: Settings['voice']): string {
  if (!voice.enabled) return 'Saved.';
  const talk = voice.stt.baseUrl !== undefined;
  const read = voice.tts.baseUrl !== undefined;
  if (!talk && !read) {
    return 'Saved. Voice is on, but nothing changes in the chat yet: the talk button only appears once you enter the address of a speech-to-text service above, and Read aloud once you enter the address of a text-to-speech service.';
  }
  if (!talk) return 'Saved. Voice is on, but the talk button only appears once you enter the address of a speech-to-text service above.';
  if (!read) return 'Saved. The talk button is now in the chat. Read aloud only appears once you enter the address of a text-to-speech service above.';
  return 'Saved. The talk button and Read aloud are now in the chat.';
}
