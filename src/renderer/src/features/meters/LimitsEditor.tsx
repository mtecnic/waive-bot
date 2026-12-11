import { useEffect, useMemo, useState } from 'react';
import { ModelPrice } from '../../../../shared/budgets';
import type { BudgetLimits } from '../../../../shared/budgets';
import type { Settings } from '../../../../shared/settings';
import { useAppStore } from '../../state/appStore';
import { LIMIT_FIELDS, num, parseLimitsDraft, ROUND_FIELDS, toDraft } from './limitsDraft';
import type { Draft } from './limitsDraft';
import './meters.css';

export interface LimitsEditorProps {
  limits: BudgetLimits;
  onChange(next: BudgetLimits): void;
}

/** Models a price can be entered for: the ones in use and the ones hosted providers list. Models on this PC cost nothing. */
function pricedModels(settings: Settings, loaded: Record<string, { models: { id: string }[] }>): string[] {
  const local = new Set(settings.providers.filter((provider) => provider.local).map((provider) => provider.id));
  const refs = new Set<string>(Object.keys(settings.prices));
  const add = (ref: string | undefined): void => {
    if (ref !== undefined && !local.has(ref.slice(0, ref.indexOf('/')))) refs.add(ref);
  };
  for (const ref of Object.values(settings.roles)) add(ref);
  for (const bot of settings.bots) add(bot.model);
  for (const ref of settings.failover.fallbacks) add(ref);
  add(settings.integrations.discord.model);
  for (const provider of settings.providers) {
    if (provider.local || !provider.enabled) continue;
    for (const model of loaded[provider.id]?.models ?? []) refs.add(`${provider.id}/${model.id}`);
  }
  return [...refs].sort();
}

type PriceDraft = { input: string; output: string; cached: string };

function PriceRows() {
  const settings = useAppStore((s) => s.settings);
  const loaded = useAppStore((s) => s.models);
  const saveSettings = useAppStore((s) => s.saveSettings);
  const [drafts, setDrafts] = useState<Record<string, PriceDraft>>({});
  const [note, setNote] = useState<{ ref: string; text: string; ok: boolean } | null>(null);

  const refs = useMemo(() => (settings === null ? [] : pricedModels(settings, loaded)), [settings, loaded]);
  if (settings === null) return null;

  const draftOf = (ref: string): PriceDraft => {
    const own = drafts[ref];
    if (own !== undefined) return own;
    const price = settings.prices[ref];
    return {
      input: price === undefined ? '' : String(price.inputPerMTok),
      output: price === undefined ? '' : String(price.outputPerMTok),
      cached: price?.cachedInputPerMTok === undefined ? '' : String(price.cachedInputPerMTok),
    };
  };
  const edit = (ref: string, patch: Partial<PriceDraft>): void => {
    setDrafts((all) => ({ ...all, [ref]: { ...draftOf(ref), ...patch } }));
    setNote(null);
  };

  const save = async (ref: string): Promise<void> => {
    const draft = draftOf(ref);
    const prices = { ...settings.prices };
    if (draft.input.trim() === '' && draft.output.trim() === '' && draft.cached.trim() === '') {
      // No price at all means "not known", which is different from a price of zero.
      delete prices[ref];
    } else {
      const parsed = ModelPrice.safeParse({
        inputPerMTok: num(draft.input),
        outputPerMTok: num(draft.output),
        ...(draft.cached.trim() === '' ? {} : { cachedInputPerMTok: num(draft.cached) }),
      });
      if (!parsed.success) {
        setNote({ ref, ok: false, text: 'Enter a price for what you send and for what you get back, as plain numbers (for example 3 and 15).' });
        return;
      }
      prices[ref] = parsed.data;
    }
    const ok = await saveSettings({ ...settings, prices });
    if (ok) setDrafts(({ [ref]: _saved, ...others }) => others);
    setNote({ ref, ok, text: ok ? 'Saved.' : 'The price could not be saved. Please try again.' });
  };

  return (
    <div className="limits-prices">
      <h4>Prices</h4>
      <p className="muted">
        The app has no price list of its own. Enter what your provider charges per million tokens and costs are worked out from it. A model with no price shows as
        &quot;cost not known&quot;, and the money limits cannot apply to it. Models that run on this PC cost nothing.
      </p>
      {refs.length === 0 && <p className="muted">No online model is set up yet, so there is nothing to price.</p>}
      {refs.map((ref) => {
        const draft = draftOf(ref);
        return (
          <div className="limits-price-row" key={ref} data-testid="price-row" data-model={ref}>
            <span className="limits-price-model mono">{ref}</span>
            <label>
              Sending
              <input data-testid="price-input" inputMode="decimal" value={draft.input} placeholder="not known" onChange={(e) => edit(ref, { input: e.target.value })} />
            </label>
            <label>
              Receiving
              <input data-testid="price-output" inputMode="decimal" value={draft.output} placeholder="not known" onChange={(e) => edit(ref, { output: e.target.value })} />
            </label>
            <label>
              Reused (cached)
              <input data-testid="price-cached" inputMode="decimal" value={draft.cached} placeholder="same as sending" onChange={(e) => edit(ref, { cached: e.target.value })} />
            </label>
            <button type="button" data-testid="price-save" onClick={() => void save(ref)}>
              Save price
            </button>
            {note?.ref === ref && (
              <span className={note.ok ? 'limits-note' : 'limits-note limits-note-error'} data-testid="price-note" role="status">
                {note.text}
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}

/**
 * Edits every limit and the price of each online model. The limits are
 * handed back through `onChange` only when every value is one the app
 * accepts; prices are saved to settings from here.
 */
export function LimitsEditor({ limits, onChange }: LimitsEditorProps) {
  const [draft, setDraft] = useState<Draft>(() => toDraft(limits));
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  // Limits changed elsewhere (another window, a restored settings file): show what is in force now.
  useEffect(() => {
    setDraft(toDraft(limits));
  }, [limits]);

  const set = (key: keyof Draft, value: string): void => {
    setDraft((d) => ({ ...d, [key]: value }));
    setError(null);
    setSaved(false);
  };

  const save = (): void => {
    const next = parseLimitsDraft(draft);
    if (next === null) {
      setError('One of the values is missing or out of range. Use whole numbers for counts and tokens (at least 1,000 tokens), and amounts of 0 or more for money.');
      return;
    }
    onChange(next);
    setSaved(true);
  };

  return (
    <section className="limits-editor" data-testid="limits-editor">
      <h3>Limits</h3>
      <p className="limits-hard" data-testid="limits-hard-stop">
        These are hard stops enforced by the app itself: when a limit is reached the work stops and you get a report, whatever the bot says.
      </p>
      <div className="limits-grid">
        {LIMIT_FIELDS.map((field) => (
          <label key={field.key} className="limits-field">
            <span>{field.label}</span>
            <input data-testid={`limit-${field.key}`} inputMode={field.money === true ? 'decimal' : 'numeric'} value={draft[field.key]} onChange={(e) => set(field.key, e.target.value)} />
            <span className="muted">{field.hint}</span>
          </label>
        ))}
        {ROUND_FIELDS.map((field) => (
          <label key={field.key} className="limits-field">
            <span>{field.label}</span>
            <input data-testid={`limit-extraRounds-${field.key}`} inputMode="numeric" value={draft[`round-${field.key}`]} onChange={(e) => set(`round-${field.key}`, e.target.value)} />
            <span className="muted">Between 0 and 10.</span>
          </label>
        ))}
      </div>
      <div className="row">
        <button type="button" className="primary" data-testid="limits-save" onClick={save}>
          Save limits
        </button>
        {saved && (
          <span className="limits-note" data-testid="limits-saved" role="status">
            Saved. The new limits apply from the next step of any task.
          </span>
        )}
        {error !== null && (
          <span className="limits-note limits-note-error" data-testid="limits-error" role="alert">
            {error}
          </span>
        )}
      </div>
      <PriceRows />
    </section>
  );
}
