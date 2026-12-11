import { useCallback, useEffect, useState } from 'react';
import type { SkillProposal, SkillReview, SkillSummary } from '../../../../shared/skills';
import type { TrustedFolder, TrustPrompt } from '../../../../shared/trust';
import {
  type SkillsPanelProps,
  canApprove,
  canBlock,
  dateText,
  diffLines,
  findingLabel,
  findingsBySeverity,
  findingsLine,
  SCRIPTS_NOTE,
  sizeText,
  SKILLS_INTRO,
  SKILLS_REVIEW_NOTE,
  SOURCE_TEXT,
  STATE_TEXT,
  TRUST_NOTE,
  TRUST_QUESTION,
} from './skillsModel';

/**
 * Skills, on the "Web and add-ons" page (M8): add one from a folder, see
 * what state each is in, read one before approving it (its files, what the
 * check found, the text itself, and whether it brings program files),
 * approve, block or remove it, look at what bots suggested, and answer for
 * folders that bring instructions of their own.
 *
 * Everything a skill says about itself is shown as plain text. The sentence
 * beside a finding is the app's; the short excerpt under it is the skill's,
 * cut and escaped by the main process before it gets here.
 */


/** Long text from a skill: wrapped, and scrolled inside its own box so the buttons stay in reach. */
const PRE = { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 360, overflowY: 'auto' } as const;
const CHANGED = { fontWeight: 600 } as const;

function ReviewPanel({ review, busy, onApprove, onClose }: { review: SkillReview; busy: boolean; onApprove(name: string): void; onClose(): void }) {
  const { summary } = review;
  const groups = findingsBySeverity(summary.findings);
  return (
    <div className="add-provider" data-testid={`skill-review-panel-${summary.name}`}>
      <p className="muted">{SKILLS_REVIEW_NOTE}</p>
      <p>
        <strong>{summary.name}</strong> · {SOURCE_TEXT[summary.source]}
        {summary.provenance !== '' && <span className="muted"> · {summary.provenance}</span>}
      </p>
      <p data-testid={`skill-description-${summary.name}`}>It says it is for: &quot;{summary.description}&quot;</p>

      {summary.hasScripts && (
        <p data-testid={`skill-has-scripts-${summary.name}`}>
          {SCRIPTS_NOTE}
        </p>
      )}

      <h4>What the check found</h4>
      <p className="muted" data-testid={`skill-findings-line-${summary.name}`}>
        {findingsLine(summary.findings)}
      </p>
      {groups.map((group) => (
        <div key={group.severity} data-testid={`skill-findings-${group.severity}`}>
          <p>
            <strong>{group.title}</strong>
          </p>
          <ul>
            {group.findings.map((finding) => (
              <li key={finding.id} data-testid={`skill-finding-${finding.id}`}>
                {findingLabel(finding.rule)}
                {finding.file !== '' && <span className="muted"> · in {finding.file}</span>}
                {finding.excerpt !== '' && (
                  <>
                    <br />
                    <code>{finding.excerpt}</code>
                  </>
                )}
              </li>
            ))}
          </ul>
        </div>
      ))}

      <h4>Its files</h4>
      <ul data-testid={`skill-files-${summary.name}`}>
        {review.files.map((file) => (
          <li key={file.path}>
            {file.path} <span className="muted">({sizeText(file.bytes)})</span>
          </li>
        ))}
      </ul>

      <h4>What it tells a bot</h4>
      <pre className="md-pre" style={PRE} data-testid={`skill-body-${summary.name}`}>
        {review.body}
      </pre>

      <div className="row">
        {canApprove(summary.state) && (
          <button type="button" disabled={busy} data-testid={`skill-approve-${summary.name}`} onClick={() => onApprove(summary.name)}>
            I have read it. Approve
          </button>
        )}
        <button type="button" data-testid="skill-review-close" onClick={onClose}>
          Close
        </button>
      </div>
      {!canApprove(summary.state) && summary.state !== 'reviewed' && <p className="muted">{STATE_TEXT[summary.state].hint}</p>}
    </div>
  );
}

/** The page itself, drawn from what it is given. It holds no state and asks for nothing. */
export function SkillsPanel(props: SkillsPanelProps) {
  const { skills, review, proposals, prompts, trusted, message, busy } = props;
  return (
    <section className="feature-view" data-testid="skills-view">
      <h3>Skills</h3>
      <p className="muted">{SKILLS_INTRO}</p>

      {prompts.map((prompt, n) => (
        <div key={`${prompt.folder}\n${prompt.digest}`} className="card" data-testid={`trust-prompt-${n}`}>
          <p>
            <strong>{TRUST_QUESTION}</strong>
          </p>
          <p>
            <code>{prompt.folder}</code>
          </p>
          <p className="muted">{TRUST_NOTE}</p>
          <ul data-testid={`trust-files-${n}`}>
            {prompt.files.slice(0, 12).map((file) => (
              <li key={file}>{file}</li>
            ))}
            {prompt.files.length > 12 && <li className="muted">and {prompt.files.length - 12} more</li>}
          </ul>
          <div className="row">
            <button type="button" disabled={busy} data-testid={`trust-allow-${n}`} onClick={() => props.onTrust(prompt, 'trust')}>
              Yes, use them
            </button>
            <button type="button" disabled={busy} data-testid={`trust-decline-${n}`} onClick={() => props.onTrust(prompt, 'dont')}>
              No
            </button>
          </div>
        </div>
      ))}

      <div className="row">
        <button type="button" disabled={busy} data-testid="skills-install" onClick={props.onInstall}>
          Add a skill from a folder…
        </button>
      </div>
      {message !== null && (
        <p role="status" data-testid="skills-message">
          {message}
        </p>
      )}

      {skills.length === 0 && (
        <p className="muted" data-testid="skills-empty">
          No skills yet. A skill is a folder with a file called SKILL.md in it.
        </p>
      )}
      <div className="card-list">
        {skills.map((skill) => (
          <div key={skill.name} className="card" data-testid={`skill-${skill.name}`}>
            <div className="card-head">
              <strong>{skill.name}</strong>
              <span className="muted" data-testid={`skill-state-${skill.name}`} title={STATE_TEXT[skill.state].hint}>
                {STATE_TEXT[skill.state].label}
              </span>
              <span className="spacer" />
              <button type="button" data-testid={`skill-review-${skill.name}`} onClick={() => props.onOpen(skill.name)}>
                {skill.state === 'reviewed' ? 'Read' : 'Review'}
              </button>
              {canBlock(skill.state) && (
                <button type="button" disabled={busy} data-testid={`skill-block-${skill.name}`} onClick={() => props.onBlock(skill.name)}>
                  Block
                </button>
              )}
              <button type="button" className="danger" disabled={busy} data-testid={`skill-remove-${skill.name}`} onClick={() => props.onRemove(skill.name)}>
                Remove
              </button>
            </div>
            <p className="muted">
              {skill.description}
              {skill.hasScripts && ' · Comes with program files'}
              {skill.findings.length > 0 && ` · ${skill.findings.length} ${skill.findings.length === 1 ? 'thing' : 'things'} to look at`}
              {skill.expiresAt !== undefined && dateText(skill.expiresAt) !== '' && ` · Ends ${dateText(skill.expiresAt)}`}
            </p>
            {skill.state !== 'reviewed' && <p className="muted">{STATE_TEXT[skill.state].hint}</p>}
            {review !== null && review.summary.name === skill.name && <ReviewPanel review={review} busy={busy} onApprove={props.onApprove} onClose={props.onCloseReview} />}
          </div>
        ))}
      </div>

      {proposals.length > 0 && (
        <>
          <h4>Suggested by your bots</h4>
          <p className="muted">A bot can suggest a skill, but it cannot add one. If you apply a suggestion it is checked and then waits above for your review, like any other skill.</p>
          <div className="card-list">
            {proposals.map((proposal) => {
              const lines = diffLines(proposal.diff);
              return (
                <div key={proposal.id} className="card" data-testid={`skill-proposal-${proposal.id}`}>
                  <div className="card-head">
                    <strong>{proposal.name}</strong>
                    <span className="muted">
                      suggested by {proposal.botId}
                      {dateText(proposal.createdAt) !== '' && ` on ${dateText(proposal.createdAt)}`}
                    </span>
                    <span className="spacer" />
                    <button type="button" disabled={busy} data-testid={`skill-proposal-apply-${proposal.id}`} onClick={() => props.onApplyProposal(proposal.id)}>
                      Apply
                    </button>
                    <button type="button" disabled={busy} data-testid={`skill-proposal-reject-${proposal.id}`} onClick={() => props.onRejectProposal(proposal.id)}>
                      Discard
                    </button>
                  </div>
                  {lines.length > 0 ? (
                    <>
                      <p className="muted">What would change in the skill you have (lines with + are new, lines with - would go):</p>
                      <pre className="md-pre" style={PRE} data-testid={`skill-proposal-diff-${proposal.id}`}>
                        {lines.map((line, i) => (
                          <span key={i} style={line.kind === 'same' ? undefined : CHANGED}>
                            {line.kind === 'added' ? '+ ' : line.kind === 'removed' ? '- ' : '  '}
                            {line.text}
                            {'\n'}
                          </span>
                        ))}
                      </pre>
                    </>
                  ) : (
                    <>
                      <p className="muted">This would be a new skill:</p>
                      <pre className="md-pre" style={PRE} data-testid={`skill-proposal-body-${proposal.id}`}>
                        {proposal.body}
                      </pre>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}

      {trusted.length > 0 && (
        <>
          <h4>Folders whose instructions you allowed</h4>
          <ul data-testid="trust-list">
            {trusted.map((folder, n) => (
              <li key={folder.folder}>
                <code>{folder.folder}</code>
                {dateText(folder.trustedAt) !== '' && <span className="muted"> · since {dateText(folder.trustedAt)}</span>}{' '}
                <button type="button" disabled={busy} data-testid={`trust-revoke-${n}`} onClick={() => props.onRevokeTrust(folder.folder)}>
                  Stop using them
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

const FAILED = 'That did not work. Please try again.';

export function SkillsView() {
  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const [review, setReview] = useState<SkillReview | null>(null);
  const [proposals, setProposals] = useState<SkillProposal[]>([]);
  const [prompts, setPrompts] = useState<TrustPrompt[]>([]);
  const [trusted, setTrusted] = useState<TrustedFolder[]>([]);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const loadSkills = useCallback((): void => {
    void window.waivebot.skills.list().then(setSkills).catch(() => undefined);
    void window.waivebot.skills.proposals().then(setProposals).catch(() => undefined);
  }, []);
  const loadTrust = useCallback((): void => {
    void window.waivebot.trust.pending().then(setPrompts).catch(() => undefined);
    void window.waivebot.trust.list().then(setTrusted).catch(() => undefined);
  }, []);

  useEffect(() => {
    loadSkills();
    loadTrust();
    const stopSkills = window.waivebot.skills.onChanged(loadSkills);
    const stopTrust = window.waivebot.trust.onChanged(loadTrust);
    return () => {
      stopSkills();
      stopTrust();
    };
  }, [loadSkills, loadTrust]);

  /** Runs one action with the buttons held, and says so in plain words if it fails. */
  const act = async (work: () => Promise<string | null | void>): Promise<void> => {
    setBusy(true);
    try {
      const said = await work();
      setMessage(typeof said === 'string' ? said : null);
    } catch {
      setMessage(FAILED);
    } finally {
      setBusy(false);
      loadSkills();
      loadTrust();
    }
  };

  const open = (name: string): void =>
    void act(async () => {
      // Opening is what the main process counts as "read": approval is for exactly what this call returned.
      const next = await window.waivebot.skills.review(name);
      setReview(next);
      return next === null ? 'That skill is no longer there.' : null;
    });

  return (
    <SkillsPanel
      skills={skills}
      review={review}
      proposals={proposals}
      prompts={prompts}
      trusted={trusted}
      message={message}
      busy={busy}
      onInstall={() =>
        void act(async () => {
          const result = await window.waivebot.skills.pickAndInstall();
          if (result === null) return null;
          if (!result.ok) return result.message ?? 'The skill could not be added.';
          if (result.name !== undefined) setReview(await window.waivebot.skills.review(result.name));
          return `Added "${result.name ?? 'the skill'}". ${result.message ?? ''}`.trim();
        })
      }
      onOpen={open}
      onCloseReview={() => setReview(null)}
      onApprove={(name) =>
        void act(async () => {
          const result = await window.waivebot.skills.approve(name);
          if (!result.ok) {
            // Usually: the files changed after it was opened. Show what is there now.
            setReview(await window.waivebot.skills.review(name));
            return result.message ?? 'The skill could not be approved.';
          }
          setReview(null);
          return `Approved "${name}". Tick it on a bot's page to let that bot use it.`;
        })
      }
      onBlock={(name) =>
        void act(async () => {
          await window.waivebot.skills.block(name);
          setReview((current) => (current?.summary.name === name ? null : current));
        })
      }
      onRemove={(name) =>
        void act(async () => {
          await window.waivebot.skills.remove(name);
          setReview((current) => (current?.summary.name === name ? null : current));
        })
      }
      onApplyProposal={(id) =>
        void act(async () => {
          const result = await window.waivebot.skills.applyProposal(id);
          if (!result.ok) return result.message ?? 'The suggestion could not be applied.';
          if (result.name !== undefined) setReview(await window.waivebot.skills.review(result.name));
          return `"${result.name ?? 'The skill'}" now waits for your review. ${result.message ?? ''}`.trim();
        })
      }
      onRejectProposal={(id) => void act(() => window.waivebot.skills.rejectProposal(id))}
      onTrust={(prompt, choice) =>
        void act(async () => {
          const done = await window.waivebot.trust.decide(prompt.folder, prompt.digest, choice);
          if (!done) return 'The files in that folder changed in the meantime. You will be asked again the next time a bot works there.';
          return choice === 'trust' ? 'The folder\'s instructions will be used. Any skills it brings wait above for your review.' : 'The folder\'s instructions will not be used.';
        })
      }
      onRevokeTrust={(folder) => void act(() => window.waivebot.trust.revoke(folder))}
    />
  );
}
