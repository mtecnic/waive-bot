import type { MeterSnapshot, UsageTotals } from '../../../../shared/budgets';
import { useAppStore } from '../../state/appStore';
import { cachedLabel, costHint, costLabel, tokenLabel, tokensOf } from './format';
import './meters.css';

/** The widest the fixed part may be drawn, so a huge tool list never hides how much the conversation itself takes. */
const OVERHEAD_CAP_PERCENT = 40;

function Figure({ label, totals, testId, detailed }: { label: string; totals: UsageTotals; testId: string; detailed: boolean }) {
  const used = tokensOf(totals);
  const title = [
    `${tokenLabel(totals.input)} tokens sent, ${tokenLabel(totals.output)} received, in ${totals.calls} request${totals.calls === 1 ? '' : 's'}.`,
    `Reused from the provider's cache: ${cachedLabel(totals)}.`,
    costHint(totals),
  ].join(' ');
  return (
    <span className="meter-figure" data-testid={testId} title={title}>
      <span className="meter-label">{label}</span>
      <span className="meter-tokens">{tokenLabel(used)} tokens</span>
      <span className="meter-cost" data-testid={`${testId}-cost`}>
        {costLabel(totals)}
      </span>
      {detailed && (
        <span className="meter-cached muted" data-testid={`${testId}-cached`}>
          cached: {cachedLabel(totals)}
        </span>
      )}
    </span>
  );
}

/**
 * How full the model's working space is, from the latest request only. It
 * is a different figure from cost and is never added up. The fixed part (the
 * instructions and the list of tools, sent with every request) is drawn as
 * its own segment.
 */
function ContextMeter({ context }: { context: NonNullable<MeterSnapshot['context']> }) {
  const budget = Math.max(1, context.budget);
  const overhead = Math.min(context.parts.overhead, context.used);
  const rest = Math.max(0, context.used - overhead);
  const overheadPercent = Math.min(OVERHEAD_CAP_PERCENT, (overhead / budget) * 100);
  const restPercent = Math.min(100 - overheadPercent, (rest / budget) * 100);
  const full = context.used >= budget * 0.9;
  return (
    <span
      className="context-meter"
      data-testid="context-meter"
      title={`The model's working space: ${tokenLabel(context.used, context.estimated)} of ${tokenLabel(budget)} tokens in use. ${tokenLabel(overhead, context.estimated)} of that is the fixed part sent every time (instructions and the list of tools).${context.estimated ? ' Figures with ~ are estimates.' : ''}`}
    >
      <span className="meter-label">Working space</span>
      <span className={full ? 'context-bar context-bar-full' : 'context-bar'} role="img" aria-label={`${Math.round((context.used / budget) * 100)} percent of the working space is in use`}>
        <span className="context-overhead" data-testid="context-overhead" style={{ width: `${overheadPercent}%` }} />
        <span className="context-messages" style={{ width: `${restPercent}%` }} />
      </span>
      <span className="context-text" data-testid="context-text">
        {tokenLabel(context.used, context.estimated)} of {tokenLabel(budget)}
      </span>
      <span className="context-fixed muted" data-testid="context-overhead-text">
        fixed: {tokenLabel(overhead, context.estimated)}
      </span>
    </span>
  );
}

/**
 * What the work in front of the owner is using: this task, this bot today
 * and everything today. Cost reads as an amount, as "no charge" for a model
 * on this PC, or as "cost not known" when no price was entered; it is never
 * shown as zero when it is simply unknown.
 */
export function MetersBar() {
  const meter = useAppStore((s) => s.meter);
  const simple = useAppStore((s) => s.settings?.ui.simpleMode ?? true);
  // Nothing spent yet: the strip above the page stays empty and takes no room.
  if (meter === null) return null;
  return (
    <div className="meters-bar" data-testid="meters-bar">
      <Figure label="This task" totals={meter.task} testId="meter-task" detailed={!simple} />
      <Figure label="This bot today" totals={meter.bot} testId="meter-bot" detailed={false} />
      <Figure label="Today" totals={meter.day} testId="meter-day" detailed={false} />
      {!simple && meter.context !== undefined && <ContextMeter context={meter.context} />}
    </div>
  );
}
