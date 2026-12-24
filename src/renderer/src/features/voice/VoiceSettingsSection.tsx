import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Settings } from '../../../../shared/settings';
import type { VoiceKind } from '../../../../shared/voice';
import { useAppStore } from '../../state/appStore';
import { COMPUTER_VOICE_COPY, createComputerReader } from './computerVoice';
import { afterSaveNote, formOf, RATES, voiceFromForm } from './model';
import type { Form, HalfForm } from './model';
import type { PlayerState, SpeechPlayer } from './playback';
import { computerSpeech, useComputerVoices } from './ReadAloud';
import { forgetReader, readNow, readingEnded, stopReading } from './reading';
import './voice.css';

/**
 * The Voice section of Settings: the switch, where speech is turned into
 * text and where replies are read aloud (a server on this computer or an
 * online service), their keys, the push-to-talk key and the quick-entry
 * shortcut. Shown only when simple mode is off.
 *
 * A key typed here goes straight to the vault in the main process and is
 * never shown again; the page only ever learns whether one is saved.
 */
const HALVES: { kind: VoiceKind; title: string; hint: string; urlLabel: string; urlTestId: string; testTestId: string }[] = [
  {
    kind: 'stt',
    title: 'Turning speech into text',
    hint: 'Used when you hold the talk button. The recording is sent to this address once and is not kept.',
    urlLabel: 'Address of the speech-to-text service',
    urlTestId: 'voice-stt-url',
    testTestId: 'voice-test-stt',
  },
  {
    kind: 'tts',
    title: 'Reading replies aloud',
    hint: 'Without an address, this computer reads with its own voice and nothing is sent anywhere. With one, the text of the reply is sent to that address instead.',
    urlLabel: 'Address of a text-to-speech service (optional)',
    urlTestId: 'voice-tts-url',
    testTestId: 'voice-test-tts',
  },
];

export function VoiceSettingsSection({ settings }: { settings: Settings }) {
  const saveSettings = useAppStore((s) => s.saveSettings);
  const [form, setForm] = useState<Form>(() => formOf(settings));
  const [keys, setKeys] = useState<Record<VoiceKind, string>>({ stt: '', tts: '' });
  const [hasKey, setHasKey] = useState<Record<VoiceKind, boolean>>({ stt: false, tts: false });
  const [note, setNote] = useState<{ text: string; error: boolean } | null>(null);
  const [testing, setTesting] = useState<VoiceKind | null>(null);
  const [results, setResults] = useState<Partial<Record<VoiceKind, { ok: boolean; message: string }>>>({});

  const speech = computerSpeech();
  const voices = useComputerVoices(speech);
  const [trying, setTrying] = useState<PlayerState>('idle');
  const [tryProblem, setTryProblem] = useState<string | null>(null);
  const sample = useMemo(() => {
    const how = { rate: 1 } as { voice?: string; rate: number };
    const player: SpeechPlayer = createComputerReader({
      speech,
      how: () => how,
      onChange: (next) => {
        setTrying(next);
        if (next === 'idle') readingEnded(player);
      },
    });
    return { how, player };
  }, [speech]);
  useEffect(() => () => forgetReader(sample.player), [sample]);

  // Settings changed elsewhere (or were saved): the form follows them.
  useEffect(() => setForm(formOf(settings)), [settings]);

  const refreshKeys = useCallback(async (): Promise<void> => {
    const [stt, tts] = await Promise.all([window.waivebot.serviceSecrets.has('voice', 'stt').catch(() => false), window.waivebot.serviceSecrets.has('voice', 'tts').catch(() => false)]);
    setHasKey({ stt, tts });
  }, []);
  useEffect(() => void refreshKeys(), [refreshKeys, settings.voice.stt.baseUrl, settings.voice.tts.baseUrl]);

  const setHalf = (kind: VoiceKind, patch: Partial<HalfForm>): void => setForm((f) => ({ ...f, [kind]: { ...f[kind], ...patch } }));

  /** Resolves with why it did not save, so that whoever asked (the Save button, or a Test button further up) can say so where the owner is looking. */
  const save = async (): Promise<{ ok: true } | { ok: false; message: string }> => {
    const failed = (text: string): { ok: false; message: string } => {
      setNote({ text, error: true });
      return { ok: false, message: text };
    };
    const built = voiceFromForm(form);
    if (!built.ok) return failed(built.message);
    if (!(await saveSettings({ ...settings, voice: built.voice }))) return failed('The voice settings could not be saved.');
    // The address is saved first: a key is stored for one address and goes nowhere else.
    for (const kind of ['stt', 'tts'] as const) {
      const key = keys[kind].trim();
      if (key === '') continue;
      if (built.voice[kind].baseUrl === undefined) return failed('Enter the address of the service before its key.');
      try {
        await window.waivebot.serviceSecrets.set('voice', kind, key);
      } catch {
        return failed('The key could not be saved. Secure storage may not be available on this computer.');
      }
    }
    setKeys({ stt: '', tts: '' });
    await refreshKeys();
    // "Saved." alone would be untrue in effect when voice is on and nothing can appear in the chat yet.
    // The main process has registered (or failed to register) the shortcut by now; ask it, so a refusal is said here.
    const status = await window.waivebot.voice.status().catch(() => null);
    setNote(afterSaveNote(built.voice, status, voices.length > 0));
    return { ok: true };
  };

  const removeKey = async (kind: VoiceKind): Promise<void> => {
    await window.waivebot.serviceSecrets.remove('voice', kind).catch(() => undefined);
    await refreshKeys();
  };

  const test = async (kind: VoiceKind): Promise<void> => {
    setTesting(kind);
    setResults((r) => ({ ...r, [kind]: undefined }));
    try {
      // What is tested is what is on the screen, so it is saved first. When that fails the reason is shown here,
      // beside the button that was pressed: the note by the Save button is at the far end of a long section.
      const saved = await save();
      if (!saved.ok) {
        setResults((r) => ({ ...r, [kind]: { ok: false, message: `Not tested: ${saved.message}` } }));
        return;
      }
      const result = await window.waivebot.voice.test(kind).catch(() => ({ ok: false, message: 'The test could not be run.' }));
      setResults((r) => ({ ...r, [kind]: { ok: result.ok, message: result.message ?? (result.ok ? 'It works.' : 'It did not work.') } }));
    } finally {
      setTesting(null);
    }
  };

  return (
    <section aria-labelledby="settings-voice" data-testid="settings-voice" className="voice-settings">
      <h3 id="settings-voice">Voice</h3>
      <div data-testid="voice-settings">
        <p className="muted">
          Talk instead of typing, and have replies read aloud. This computer can read with its own voice. For talking you need a speech service: a program on this computer, or an online service with a key. What you say is turned into text and
          put in the message box for you to read; it is never sent to a bot by itself, and you cannot answer an approval by voice.
        </p>
        <p className="muted voice-caveat">Speech services have been tested against stand-ins only, not against a real one, a real microphone or real speakers.</p>
        <label className="voice-switch">
          <input type="checkbox" data-testid="voice-enable" checked={form.enabled} onChange={(e) => setForm((f) => ({ ...f, enabled: e.target.checked }))} />
          <span>Use voice (lets this app use the microphone while you hold the talk button)</span>
        </label>

        {HALVES.map((half) => {
          const value = form[half.kind];
          const result = results[half.kind];
          return (
            <fieldset key={half.kind} className="voice-half" disabled={!form.enabled}>
              <legend>{half.title}</legend>
              <p className="muted">{half.hint}</p>
              {half.kind === 'tts' && (
                <>
                  <label className="voice-switch">
                    <input type="checkbox" data-testid="voice-read-replies" checked={form.readReplies} onChange={(e) => setForm((f) => ({ ...f, readReplies: e.target.checked }))} />
                    <span>Read each reply aloud when it is finished, in the conversation that is open</span>
                  </label>
                  {value.baseUrl.trim() === '' &&
                    (voices.length === 0 ? (
                      <p className="muted" data-testid="voice-computer-none">
                        {COMPUTER_VOICE_COPY.none}
                      </p>
                    ) : (
                      <>
                        <label>
                          <span>This computer’s voice</span>
                          <select data-testid="voice-computer" value={voices.some((voice) => voice.name === form.computerVoice) ? form.computerVoice : ''} onChange={(e) => setForm((f) => ({ ...f, computerVoice: e.target.value }))}>
                            <option value="">The usual one</option>
                            {voices.map((voice) => (
                              <option key={voice.name} value={voice.name}>
                                {voice.name} ({voice.lang})
                              </option>
                            ))}
                          </select>
                        </label>
                        <label>
                          <span>It reads</span>
                          <select data-testid="voice-computer-rate" value={form.rate} onChange={(e) => setForm((f) => ({ ...f, rate: Number(e.target.value) }))}>
                            {[...RATES, ...(RATES.some((rate) => rate.value === form.rate) ? [] : [{ value: form.rate, label: `At ${String(form.rate)} times the usual speed` }])].map((rate) => (
                              <option key={rate.value} value={rate.value}>
                                {rate.label}
                              </option>
                            ))}
                          </select>
                        </label>
                        <div className="voice-row">
                          <button
                            type="button"
                            data-testid="voice-computer-try"
                            onClick={() => {
                              setTryProblem(null);
                              if (trying !== 'idle') return stopReading();
                              sample.how.rate = form.rate;
                              if (form.computerVoice === '') delete sample.how.voice;
                              else sample.how.voice = form.computerVoice;
                              readNow(sample.player, () => {
                                void sample.player.play('This is how your replies will sound.').then((result) => {
                                  if (result.ok) return;
                                  setTryProblem(result.message);
                                  readingEnded(sample.player);
                                });
                              });
                            }}
                          >
                            {trying === 'idle' ? 'Listen to it' : 'Stop'}
                          </button>
                          {tryProblem !== null && (
                            <span role="status" className="voice-problem" data-testid="voice-computer-problem">
                              {tryProblem}
                            </span>
                          )}
                        </div>
                      </>
                    ))}
                </>
              )}
              <label>
                <span>{half.urlLabel}</span>
                <input
                  type="url"
                  data-testid={half.urlTestId}
                  value={value.baseUrl}
                  placeholder="http://127.0.0.1:8000"
                  spellCheck={false}
                  onChange={(e) => setHalf(half.kind, { baseUrl: e.target.value })}
                />
              </label>
              <label>
                <span>Kind of service</span>
                <select value={value.flavor} data-testid={`voice-${half.kind}-flavor`} onChange={(e) => setHalf(half.kind, { flavor: e.target.value as HalfForm['flavor'] })}>
                  <option value="auto">Work it out for me</option>
                  <option value="openai">OpenAI-style audio service</option>
                  <option value="simple">Simple service (one address for the job)</option>
                </select>
              </label>
              <label>
                <span>Model name (optional)</span>
                <input type="text" value={value.model} spellCheck={false} onChange={(e) => setHalf(half.kind, { model: e.target.value })} />
              </label>
              {half.kind === 'tts' && (
                <label>
                  <span>Voice name (optional)</span>
                  <input type="text" value={value.voice} spellCheck={false} onChange={(e) => setHalf('tts', { voice: e.target.value })} />
                </label>
              )}
              <label>
                <span>Key (only for an online service; a program on this computer needs none)</span>
                <input
                  type="password"
                  data-testid={`voice-${half.kind}-key`}
                  value={keys[half.kind]}
                  autoComplete="off"
                  placeholder={hasKey[half.kind] ? 'A key is saved. Type a new one to replace it.' : ''}
                  onChange={(e) => setKeys((k) => ({ ...k, [half.kind]: e.target.value }))}
                />
              </label>
              <div className="voice-row">
                <button type="button" data-testid={half.testTestId} disabled={testing !== null || value.baseUrl.trim() === ''} onClick={() => void test(half.kind)}>
                  {testing === half.kind ? 'Testing…' : 'Test'}
                </button>
                {hasKey[half.kind] && (
                  <button type="button" data-testid={`voice-${half.kind}-key-remove`} onClick={() => void removeKey(half.kind)}>
                    Remove the saved key
                  </button>
                )}
                {result !== undefined && (
                  <span role="status" data-testid={`voice-${half.kind}-result`} data-ok={result.ok ? 'yes' : 'no'} className={result.ok ? 'voice-ok' : 'voice-problem'}>
                    {result.message}
                  </span>
                )}
              </div>
            </fieldset>
          );
        })}

        <fieldset className="voice-half" disabled={!form.enabled}>
          <legend>Keys</legend>
          <label>
            <span>Hold this key to talk, while this app is in front</span>
            <input type="text" data-testid="voice-ptt-key" value={form.pushToTalkKey} spellCheck={false} onChange={(e) => setForm((f) => ({ ...f, pushToTalkKey: e.target.value }))} />
          </label>
        </fieldset>

        <fieldset className="voice-half">
          <legend>Quick entry</legend>
          <p className="muted">A small box you can open from anywhere on this computer with a shortcut. What you type there is put in the message box of this app; nothing is sent until you send it.</p>
          <label className="voice-switch">
            <input type="checkbox" data-testid="voice-quick-entry" checked={form.quickEnabled} onChange={(e) => setForm((f) => ({ ...f, quickEnabled: e.target.checked }))} />
            <span>Open quick entry with a shortcut</span>
          </label>
          <label>
            <span>Shortcut</span>
            <input type="text" data-testid="voice-quick-entry-key" value={form.quickAccelerator} spellCheck={false} disabled={!form.quickEnabled} onChange={(e) => setForm((f) => ({ ...f, quickAccelerator: e.target.value }))} />
          </label>
          <p className="muted">If another program already uses the shortcut, quick entry stays inactive; choose a different one.</p>
        </fieldset>

        <div className="voice-row">
          <button type="button" className="primary" data-testid="voice-save" onClick={() => void save()}>
            Save voice settings
          </button>
          {note !== null && (
            <span role="status" data-testid="voice-note" className={note.error ? 'voice-problem' : 'voice-ok'}>
              {note.text}
            </span>
          )}
        </div>
      </div>
    </section>
  );
}
