import { useEffect, useState } from 'react';
import type { SkillSummary } from '../../../../shared/skills';
import { botSkillRows, toggleSkill } from './skillsModel';

export interface BotSkillsProps {
  botId: string;
  /** The skills switched on for this bot (`BotDefinition.skills`). */
  enabled: readonly string[];
  onChange(next: string[]): void;
}

/**
 * The tick list itself, given the skills. Only an approved skill can be
 * ticked; one that is switched on but not usable now is listed with the
 * reason, and can only be switched off. Skill names and descriptions are
 * the skills' own text and are shown as text.
 */
export function BotSkillsList({ skills, enabled, onChange }: { skills: readonly SkillSummary[] | null; enabled: readonly string[]; onChange(next: string[]): void }) {
  const rows = skills === null ? [] : botSkillRows(skills, enabled);
  return (
    <fieldset className="bot-group" data-testid="bot-skills">
      <legend>Skills</legend>
      <p className="muted">Skills are instructions you add to a bot. Tick the ones this bot should know about. Only skills you approved under &quot;Web and add-ons&quot; are listed.</p>
      {skills === null && <p className="muted">Loading the skills…</p>}
      {skills !== null && rows.length === 0 && (
        <p className="muted" data-testid="bot-skills-empty">
          There are no approved skills yet.
        </p>
      )}
      {rows.map((row) => (
        <label key={row.name} className="bot-check">
          <input
            type="checkbox"
            data-testid={`bot-skill-${row.name}`}
            checked={row.checked}
            // A skill that is not usable can be switched off, never on.
            disabled={!row.usable && !row.checked}
            onChange={(e) => onChange(toggleSkill(enabled, row.name, e.target.checked))}
          />
          <span>
            {row.name}
            {row.description !== '' && <span className="muted"> · {row.description}</span>}
            {row.note !== undefined && (
              <span className="muted" data-testid={`bot-skill-note-${row.name}`}>
                {' '}
                ({row.note})
              </span>
            )}
          </span>
        </label>
      ))}
    </fieldset>
  );
}

/**
 * On a bot's page: which reviewed skills are switched on for it. Ticking a
 * skill only adds its line to the bot's list of skills; the bot reads the
 * steps when a task calls for them.
 */
export function BotSkills({ enabled, onChange }: BotSkillsProps) {
  const [skills, setSkills] = useState<SkillSummary[] | null>(null);

  useEffect(() => {
    let live = true;
    const load = (): void => {
      void window.waivebot.skills
        .list()
        .then((list) => live && setSkills(list))
        .catch(() => live && setSkills([]));
    };
    load();
    const stop = window.waivebot.skills.onChanged(load);
    return () => {
      live = false;
      stop();
    };
  }, []);

  return <BotSkillsList skills={skills} enabled={enabled} onChange={onChange} />;
}
