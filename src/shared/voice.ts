import { z } from 'zod';
import { isLoopbackUrl } from './url';

/**
 * Contract for voice (requirement S11). Speech becomes text in the message
 * box for the owner to read and send; it never goes straight to a bot and
 * never answers an approval. A transcript is untrusted input like anything
 * typed by a stranger. Audio is never stored.
 */

/** https anywhere, or http on this computer only. */
const VoiceUrl = z
  .string()
  .url()
  .max(2048)
  .refine((value) => /^https:\/\//i.test(value) || (/^http:\/\//i.test(value) && isLoopbackUrl(value)), 'Use an https address, or http on this computer.');

export const VoiceEndpoint = z.object({
  /** Unset means this half of voice is not set up. */
  baseUrl: VoiceUrl.optional(),
  /** 'openai': /v1/audio/transcriptions and /v1/audio/speech. 'simple': one POST of the bytes or the text. 'auto' tries the first, then the second. */
  flavor: z.enum(['auto', 'openai', 'simple']).default('auto'),
  model: z.string().min(1).max(128).optional(),
  voice: z.string().min(1).max(64).optional(),
});
export type VoiceEndpoint = z.infer<typeof VoiceEndpoint>;

/** One key, optionally with modifiers, as Electron names accelerators. */
const Accelerator = z.string().min(1).max(40).regex(/^[A-Za-z0-9+]+$/);

export const VoiceSettings = z.object({
  enabled: z.boolean().default(false),
  /** Speech to text. */
  stt: VoiceEndpoint.prefault({}),
  /** Text to speech by a service. Without an address, the computer's own voices read. */
  tts: VoiceEndpoint.prefault({}),
  /** How the computer's own voice reads. `voice` is its name as the system gives it; unset means the system's usual one. */
  computerVoice: z.object({ voice: z.string().min(1).max(200).optional(), rate: z.number().min(0.5).max(2).default(1) }).prefault({}),
  /** Reads each finished reply aloud by itself, in the conversation that is open. */
  readReplies: z.boolean().default(false),
  /** Held down to talk, while the app's window has the keyboard. */
  pushToTalkKey: Accelerator.default('F9'),
  /** A small entry window opened from anywhere with a shortcut. Off unless the owner switches it on. */
  quickEntry: z.object({ enabled: z.boolean().default(false), accelerator: Accelerator.default('Alt+Space') }).prefault({}),
});
export type VoiceSettings = z.infer<typeof VoiceSettings>;

export const VoiceKind = z.enum(['stt', 'tts']);
export type VoiceKind = z.infer<typeof VoiceKind>;

export interface VoiceStatus {
  /** Speech to text is set up. */
  stt: boolean;
  /** Text to speech is set up. */
  tts: boolean;
  /** The app's window may use the microphone (voice is switched on). */
  micAllowed: boolean;
  /**
   * Set while the system refused the quick-entry shortcut (another program holds it): a sentence for the owner.
   * Read from the main process each time, so a shortcut changed in Settings is answered at once, not at the next start.
   */
  quickEntryProblem?: string;
}

export type VoiceTranscript = { ok: true; text: string } | { ok: false; message: string };
/**
 * The sound of one part of a text. A text is spoken a sentence at a time (one request to the speech service
 * each, so a long reply starts playing after its first sentence); `more` says another part follows.
 */
export type VoiceSpeech = { ok: true; mime: string; audio: Uint8Array; more?: boolean } | { ok: false; message: string };

export const MAX_VOICE_AUDIO_BYTES = 25 * 1024 * 1024;
export const MAX_TTS_CHARS = 4000;
/** At most this many sentences of one text are read aloud. */
export const MAX_TTS_PARTS = 20;
/** A transcript longer than this is cut; nobody speaks this much into a message box. */
export const MAX_TRANSCRIPT_CHARS = 20_000;

const AudioMime = z.string().min(1).max(100).regex(/^audio\/[A-Za-z0-9.+-]+(;\s?codecs=[A-Za-z0-9.,+-]+)?$/);
export const VoiceTranscribeReq = z.object({
  mime: AudioMime,
  bytes: z.instanceof(Uint8Array).refine((bytes) => bytes.byteLength > 0 && bytes.byteLength <= MAX_VOICE_AUDIO_BYTES, 'The recording is empty or too long.'),
});
export const VoiceSpeakReq = z.object({
  text: z.string().min(1).max(MAX_TTS_CHARS),
  /** Which sentence of the text, counted from 0. Left out: the first. */
  part: z.number().int().min(0).max(MAX_TTS_PARTS - 1).optional(),
});
export const VoiceTestReq = z.object({ kind: VoiceKind });
