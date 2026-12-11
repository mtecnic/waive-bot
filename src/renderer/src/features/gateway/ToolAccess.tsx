import { useState } from 'react';
import type { GatewayPlatform, GatewayStatus, GatewayTier } from '../../../../shared/gateway';
import type { BuiltinToolName } from '../../../../shared/tools';
import type { Settings } from '../../../../shared/settings';
import { TOOL_COPY } from '../bots/botCopy';
import { SavedCheckbox } from '../discord/parts';
import { updateSettings } from './actions';
import { BEHAVIOUR_COPY, gatewayCopy, PLATFORM_COPY, TIER_COPY } from './gatewayCopy';
import { allowToolsOf, answersInPlaces, grantableTools, peopleOf, placesOf, TIERS, withAllowTools, withAnswersInPlaces, withOwner, withoutPerson, withPersonTier, withPersonTool, withPlaceAllowed, withPlaceTier } from './model';
import type { PersonRow, PlaceRow } from './model';
import '../discord/discord.css';

/**
 * Who may make a bot do more than chat on one platform, and where. Shown on
 * the Messaging page and, for Discord, again in Settings; `scope` keeps the
 * two apart for tests.
 *
 * Everything here is a setting the owner changes in this window. Nothing a
 * person writes on the platform can reach these controls.
 */

function toolLabel(name: string): string {
  return (TOOL_COPY as Partial<Record<string, { label: string }>>)[name as BuiltinToolName]?.label ?? name;
}

function useSaver(): { failed: boolean; save: (change: (s: Settings) => Settings) => Promise<boolean> } {
  const [failed, setFailed] = useState(false);
  return {
    failed,
    save: (change) => {
      setFailed(false);
      return updateSettings(change)
        .catch(() => false)
        .then((ok) => {
          if (!ok) setFailed(true);
          return ok;
        });
    },
  };
}

function TierSelect(props: { testId: string; label: string; value: GatewayTier; onChange: (tier: GatewayTier) => void }) {
  return (
    <select data-testid={props.testId} aria-label={props.label} value={props.value} title={TIER_COPY[props.value].hint} onChange={(e) => props.onChange(e.target.value as GatewayTier)}>
      {TIERS.map((tier) => (
        <option key={tier} value={tier}>
          {TIER_COPY[tier].label}
        </option>
      ))}
    </select>
  );
}

function Person({ settings, platform, scope, person }: { settings: Settings; platform: GatewayPlatform; scope: string; person: PersonRow }) {
  const { failed, save } = useSaver();
  const allowTools = allowToolsOf(settings, platform);
  const tools = grantableTools(settings, platform, person.policy);
  return (
    <li className="dc-pairing" data-testid={`${scope}-sender-${platform}-${person.userId}`}>
      <div className="row">
        <span className="dc-pairing-who">
          <strong>{person.name}</strong>
          {person.isOwner && (
            <span className="muted" data-testid={`${scope}-sender-is-owner-${platform}-${person.userId}`}>
              {' '}
              · {BEHAVIOUR_COPY.me}
            </span>
          )}
        </span>
        <span className="spacer" />
        {/* The owner says which approved person they are. It decides who may be told about the owner, and gives nobody a tool. */}
        <button
          type="button"
          data-testid={`${scope}-sender-owner-${platform}-${person.userId}`}
          aria-pressed={person.isOwner}
          aria-label={person.isOwner ? BEHAVIOUR_COPY.notMeLabel(person.name) : BEHAVIOUR_COPY.thisIsMeLabel(person.name)}
          onClick={() => void save((s) => withOwner(s, platform, person.isOwner ? undefined : person.userId))}
        >
          {person.isOwner ? BEHAVIOUR_COPY.notMe : BEHAVIOUR_COPY.thisIsMe}
        </button>
        {allowTools && (
          <TierSelect testId={`${scope}-sender-tier-${platform}-${person.userId}`} label={gatewayCopy.mayLabel(person.name)} value={person.policy.tier} onChange={(tier) => void save((s) => withPersonTier(s, platform, person.userId, tier))} />
        )}
        <button type="button" data-testid={`${scope}-sender-remove-${platform}-${person.userId}`} aria-label={gatewayCopy.removeLabel(person.name)} onClick={() => void save((s) => withoutPerson(s, platform, person.userId))}>
          {gatewayCopy.remove}
        </button>
      </div>
      {allowTools && person.policy.tier !== 'chat' && (
        <div className="dc-tools">
          <p className="muted">{TIER_COPY[person.policy.tier].hint}</p>
          {tools.length === 0 ? (
            <p className="muted">{gatewayCopy.noTools}</p>
          ) : (
            <>
              <p className="muted">{gatewayCopy.toolsFor}</p>
              {tools.map((tool) => (
                <SavedCheckbox
                  key={tool}
                  className="dc-toggle"
                  testId={`${scope}-sender-tool-${platform}-${person.userId}-${tool}`}
                  checked={person.policy.tools.includes(tool)}
                  label={toolLabel(tool)}
                  onSave={(on) => save((s) => withPersonTool(s, platform, person.userId, tool, on))}
                />
              ))}
              {person.policy.tools.filter((tool) => tools.includes(tool)).length === 0 && <p className="muted">{gatewayCopy.noToolsTicked}</p>}
            </>
          )}
        </div>
      )}
      {failed && <p className="inline-error">{gatewayCopy.saveFailed}</p>}
    </li>
  );
}

function Place({ settings, platform, scope, place, pick }: { settings: Settings; platform: GatewayPlatform; scope: string; place: PlaceRow; pick: boolean }) {
  const { failed, save } = useSaver();
  const allowTools = allowToolsOf(settings, platform);
  const name = place.group !== undefined ? `${place.label} (${place.group})` : place.label;
  return (
    <li className="dc-pairing" data-testid={`${scope}-channel-${platform}-${place.id}`}>
      <div className="row">
        {pick ? (
          <SavedCheckbox className="dc-toggle" testId={`${scope}-channel-allow-${platform}-${place.id}`} checked={place.allowed} label={name} onSave={(on) => save((s) => withPlaceAllowed(s, platform, place, on))} />
        ) : (
          <span className="dc-pairing-who">{name}</span>
        )}
        <span className="spacer" />
        {allowTools && place.allowed && (
          <TierSelect testId={`${scope}-channel-tier-${platform}-${place.id}`} label={gatewayCopy.placeMayLabel(name)} value={place.policy.tier} onChange={(tier) => void save((s) => withPlaceTier(s, platform, place.id, tier))} />
        )}
      </div>
      {failed && <p className="inline-error">{gatewayCopy.saveFailed}</p>}
    </li>
  );
}

export function ToolAccess({ settings, platform, status, scope = 'gateway', pickPlaces = true }: { settings: Settings; platform: GatewayPlatform; status: GatewayStatus | undefined; scope?: string; pickPlaces?: boolean }) {
  const { failed, save } = useSaver();
  const allowTools = allowToolsOf(settings, platform);
  const people = peopleOf(settings, platform);
  const places = placesOf(settings, platform, status?.channels ?? []).filter((place) => pickPlaces || place.allowed);
  const words = PLATFORM_COPY[platform];
  return (
    <>
      <div className="dc-block">
        <SavedCheckbox className="dc-toggle dc-toggle-strong" testId={`${scope}-allow-tools-${platform}`} checked={allowTools} label={gatewayCopy.allowTools} onSave={(on) => save((s) => withAllowTools(s, platform, on))} />
        <p className="muted" data-testid={`${scope}-allow-tools-hint-${platform}`}>
          {gatewayCopy.allowToolsHint}
        </p>
        {failed && <p className="inline-error">{gatewayCopy.saveFailed}</p>}
      </div>

      <div className="dc-block" data-testid={`${scope}-people-${platform}`}>
        <h4 className="dc-block-title">{gatewayCopy.peopleTitle}</h4>
        {people.length === 0 ? (
          <p className="muted">{gatewayCopy.peopleEmpty}</p>
        ) : (
          <ul className="dc-pairings">
            {people.map((person) => (
              <Person key={person.userId} settings={settings} platform={platform} scope={scope} person={person} />
            ))}
          </ul>
        )}
      </div>

      {(pickPlaces || places.length > 0) && (
        <div className="dc-block" data-testid={`${scope}-places-${platform}`}>
          <h4 className="dc-block-title">{words.places}</h4>
          {pickPlaces && (
            <>
              <SavedCheckbox className="dc-toggle" testId={`${scope}-answer-places-${platform}`} checked={answersInPlaces(settings, platform)} label={words.placesToggle} onSave={(on) => save((s) => withAnswersInPlaces(s, platform, on))} />
              <p className="muted">{words.placesIntro}</p>
            </>
          )}
          {places.length > 0 && (
            <ul className="dc-pairings">
              {places.map((place) => (
                <Place key={place.id} settings={settings} platform={platform} scope={scope} place={place} pick={pickPlaces} />
              ))}
            </ul>
          )}
          {allowTools && places.some((place) => place.allowed) && <p className="muted">{gatewayCopy.placeTierHint}</p>}
        </div>
      )}
    </>
  );
}
