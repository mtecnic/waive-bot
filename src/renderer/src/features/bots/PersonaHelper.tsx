import { useState } from 'react';
import type { BotDefinition } from '../../../../shared/bots';
import { MEMORY_LIMITS } from '../../../../shared/memory';
import { memoryScopeFor, personaFiles, TONE_COPY } from './botCopy';
import type { PersonaAnswers } from './botCopy';

const EMPTY_HASH = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

/**
 * Three short steps: who the bot is, how it should sound, and what it
 * should know about the owner. The answers are written to the bot's SOUL.md
 * and USER.md through the memory store, like any other edit by the owner, so
 * the single-writer and conflict rules apply and nothing already in those
 * files is replaced.
 */
export function PersonaHelper({ bot, onClose }: { bot: BotDefinition; onClose(): void }) {
  const [step, setStep] = useState(1);
  const [answers, setAnswers] = useState<PersonaAnswers>({ botName: bot.name, role: '', tone: 'professional', toneNotes: '', ownerName: '', business: '', preferences: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const scope = memoryScopeFor(bot);
  const set = (patch: Partial<PersonaAnswers>): void => setAnswers((a) => ({ ...a, ...patch }));

  const finish = async (): Promise<void> => {
    if (scope === null) return;
    setBusy(true);
    setError(null);
    try {
      const [soul, user] = await Promise.all([window.waivebot.memory.read(scope, 'SOUL.md'), window.waivebot.memory.read(scope, 'USER.md')]);
      const next = personaFiles(answers, { soul: soul?.content ?? '', user: user?.content ?? '' });
      if (next.soul.length > MEMORY_LIMITS.capChars || next.user.length > MEMORY_LIMITS.capChars) {
        setError('There is already too much in this memory to add more. Shorten your answers, or tidy the files under Memory first.');
        return;
      }
      // Each save names the version it started from, so a file changed meanwhile is never overwritten.
      const wroteSoul = await window.waivebot.memory.write(scope, 'SOUL.md', next.soul, soul?.hash ?? EMPTY_HASH);
      const wroteUser = next.user === (user?.content ?? '') ? { ok: true as const } : await window.waivebot.memory.write(scope, 'USER.md', next.user, user?.hash ?? EMPTY_HASH);
      if (!wroteSoul.ok || !wroteUser.ok) {
        setError('The memory changed while you were answering, so nothing was overwritten. Press Finish again to add your answers to the newer version.');
        return;
      }
      setDone(true);
    } catch {
      setError('Your answers could not be saved. They are still here; please try again.');
    } finally {
      setBusy(false);
    }
  };

  if (scope === null) {
    return (
      <div className="bot-persona" data-testid="bot-persona">
        <p>This bot has no memory, so there is nowhere to keep a persona. Give it a memory above, save, and start the helper again.</p>
        <button type="button" data-testid="bot-persona-close" onClick={onClose}>
          Close
        </button>
      </div>
    );
  }

  if (done) {
    return (
      <div className="bot-persona" data-testid="bot-persona">
        <p data-testid="bot-persona-done">
          Saved. You can read and change what was written under Memory, in &quot;Who the bot is&quot; and &quot;About you&quot;
          {scope === 'shared' ? ' (shared by all bots)' : ''}.
        </p>
        <button type="button" data-testid="bot-persona-close" onClick={onClose}>
          Close
        </button>
      </div>
    );
  }

  return (
    <div className="bot-persona" data-testid="bot-persona" role="group" aria-label="Persona helper">
      <p className="muted" data-testid="bot-persona-step">
        Step {step} of 3
      </p>
      {step === 1 && (
        <>
          <h4>Who is this bot?</h4>
          <label className="bot-field">
            What it is called
            <input data-testid="bot-persona-name" value={answers.botName} maxLength={80} onChange={(e) => set({ botName: e.target.value })} />
          </label>
          <label className="bot-field">
            What it does for you, in a sentence or two
            <textarea
              data-testid="bot-persona-role"
              rows={3}
              maxLength={1000}
              placeholder="For example: It keeps our invoices in order and reminds me what is unpaid."
              value={answers.role}
              onChange={(e) => set({ role: e.target.value })}
            />
          </label>
        </>
      )}
      {step === 2 && (
        <>
          <h4>How should it sound?</h4>
          <div className="bot-persona-tones" role="radiogroup" aria-label="How it should sound">
            {(Object.keys(TONE_COPY) as PersonaAnswers['tone'][]).map((tone) => (
              <label key={tone} className="bot-check">
                <input type="radio" name="bot-persona-tone" data-testid={`bot-persona-tone-${tone}`} checked={answers.tone === tone} onChange={() => set({ tone })} />
                <span>
                  <strong>{TONE_COPY[tone].label}</strong>
                  <span className="muted"> {TONE_COPY[tone].lines[0]}</span>
                </span>
              </label>
            ))}
          </div>
          <label className="bot-field">
            Anything else about how it should write (optional)
            <input data-testid="bot-persona-tone-notes" maxLength={300} value={answers.toneNotes} onChange={(e) => set({ toneNotes: e.target.value })} />
          </label>
        </>
      )}
      {step === 3 && (
        <>
          <h4>What should it know about you?</h4>
          <label className="bot-field">
            Your name (optional)
            <input data-testid="bot-persona-owner" maxLength={80} value={answers.ownerName} onChange={(e) => set({ ownerName: e.target.value })} />
          </label>
          <label className="bot-field">
            Your business or what you use this for (optional)
            <textarea data-testid="bot-persona-business" rows={2} maxLength={1000} value={answers.business} onChange={(e) => set({ business: e.target.value })} />
          </label>
          <label className="bot-field">
            How you like things done (optional)
            <textarea
              data-testid="bot-persona-preferences"
              rows={2}
              maxLength={1000}
              placeholder="For example: I prefer short answers and prices including tax."
              value={answers.preferences}
              onChange={(e) => set({ preferences: e.target.value })}
            />
          </label>
        </>
      )}
      {error !== null && (
        <p className="bot-error" data-testid="bot-persona-error" role="alert">
          {error}
        </p>
      )}
      <div className="row">
        {step > 1 && (
          <button type="button" data-testid="bot-persona-back" disabled={busy} onClick={() => setStep(step - 1)}>
            Back
          </button>
        )}
        {step < 3 ? (
          <button type="button" className="primary" data-testid="bot-persona-next" onClick={() => setStep(step + 1)}>
            Next
          </button>
        ) : (
          <button type="button" className="primary" data-testid="bot-persona-finish" disabled={busy} onClick={() => void finish()}>
            Finish
          </button>
        )}
        <button type="button" className="ghost" data-testid="bot-persona-cancel" disabled={busy} onClick={onClose}>
          Cancel
        </button>
      </div>
    </div>
  );
}
