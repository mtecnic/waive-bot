import type { CaptureEnv, RecorderLike } from './capture';
import type { PlayerAudio } from './playback';

/**
 * The browser's own microphone and speakers, behind the two small
 * interfaces the voice logic is written against.
 *
 * NOT VERIFIED HERE: this container has no microphone and no speakers, so
 * nothing in this file has been run. Everything around it is tested with
 * stand-ins.
 */
export function browserCaptureEnv(): CaptureEnv | null {
  if (typeof navigator === 'undefined' || typeof navigator.mediaDevices?.getUserMedia !== 'function' || typeof MediaRecorder === 'undefined') return null;
  return {
    // Sound only. The app never asks for a camera, and the main process would refuse one.
    openMicrophone: () => navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false }),
    createRecorder: (stream) => {
      const media = stream as MediaStream;
      let recorder: MediaRecorder;
      try {
        recorder = new MediaRecorder(media, { mimeType: 'audio/webm' });
      } catch {
        // Not every system records webm; whatever it offers is sent with its own type.
        recorder = new MediaRecorder(media);
      }
      return recorder as unknown as RecorderLike;
    },
  };
}

export function browserPlayerAudio(): PlayerAudio | null {
  if (typeof AudioContext === 'undefined') return null;
  let context: AudioContext | null = null;
  const get = (): AudioContext => (context ??= new AudioContext());
  return {
    decode: async (bytes) => {
      const ctx = get();
      if (ctx.state === 'suspended') await ctx.resume().catch(() => undefined);
      return ctx.decodeAudioData(bytes);
    },
    play: (decoded, onEnded) => {
      const ctx = get();
      const source = ctx.createBufferSource();
      source.buffer = decoded as AudioBuffer;
      source.connect(ctx.destination);
      source.onended = onEnded;
      source.start();
      return () => {
        source.onended = null;
        try {
          source.stop();
        } catch {
          // Already finished.
        }
      };
    },
  };
}
