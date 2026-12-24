import { MAX_TTS_CHARS, MAX_TTS_PARTS } from './voice';

// A reply as it is spoken: by a speech service (agent-host/voice/service.ts) or by the computer's own voice (the page).

/** Markdown, code and links are noise when spoken. */
export function cleanForSpeech(text: string): string {
  let t = text;
  t = t.replace(/```[\s\S]*?```/g, '');
  t = t.replace(/\*\*([^*]+)\*\*/g, '$1');
  t = t.replace(/\*([^*]+)\*/g, '$1');
  t = t.replace(/`([^`]+)`/g, '$1');
  t = t.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  t = t.replace(/^#{1,6}\s+/gm, '');
  t = t.replace(/^\s*[-*+]\s+/gm, '');
  t = t.replace(/^\s*\d+\.\s+/gm, '');
  t = t.replace(/https?:\/\/\S+/g, '');
  t = t.replace(/\n{3,}/g, '\n\n');
  t = t.replace(/ {2,}/g, ' ');
  return t.trim();
}

/** Split after . ! ?, drop fragments of one character, keep at most twenty. Falls back to the text itself. */
export function splitSentences(text: string, most: number = MAX_TTS_PARTS): string[] {
  const sentences = text
    .split(/(?<=[.!?])\s+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 1)
    .slice(0, most);
  return sentences.length > 0 ? sentences : [text];
}

/**
 * What is actually sent to be spoken, one entry per request: cleaned, at most twenty sentences.
 *
 * The earlier project's caller synthesised sentence by sentence, and its thirty-second limit was sized for
 * one sentence. A whole reply in one request under that limit fails on exactly the long replies an owner
 * wants read out, with a local speech program that works at about the speed of speech; and nothing would
 * play until all of it was made.
 */
export function speechParts(text: string, most: { chars: number; parts: number } = { chars: MAX_TTS_CHARS, parts: MAX_TTS_PARTS }): string[] {
  const cleaned = cleanForSpeech(text.slice(0, most.chars));
  if (cleaned === '') return [];
  return splitSentences(cleaned, most.parts)
    .map((part) => part.trim())
    .filter((part) => part !== '');
}
