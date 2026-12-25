import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { CURATED_FILES, MEMORY_LIMITS } from '../../../../shared/memory';
import type { MemoryEntry, MemoryProposal, MemorySearchHit } from '../../../../shared/memory';
import { useAppStore } from '../../state/appStore';
import { changeLines } from './describe';
import { MeaningSection } from './MeaningSection';
import './memory.css';

/** What each file is for, in the owner's words. */
export const FILE_LABELS: Record<string, { title: string; hint: string }> = {
  'MEMORY.md': { title: 'What the bot knows', hint: 'Facts kept from earlier conversations.' },
  'USER.md': { title: 'About you', hint: 'Who you are and how you like things done.' },
  'SOUL.md': { title: 'Who the bot is', hint: 'Its character and how it should sound.' },
};

export function fileTitle(path: string): string {
  const known = FILE_LABELS[path];
  if (known !== undefined) return known.title;
  const day = /^daily\/(\d{4}-\d{2}-\d{2})\.md$/.exec(path);
  return day?.[1] !== undefined ? `Daily log, ${day[1]}` : path;
}

export function sizeLabel(chars: number): string {
  return chars < 1000 ? `${chars} characters` : `${(chars / 1000).toFixed(1)}k characters`;
}

/** The word the owner types to confirm clearing a memory. */
export const RESET_WORD = 'clear';

interface Row {
  path: string;
  entry: MemoryEntry | null;
}

/**
 * Memory, for the owner to read, change, search, clear and copy out.
 *
 * Everything here is drawn as plain text. Files and proposals hold words
 * that came from models and from conversations; none of it is ever rendered
 * as markup or acted on.
 */
export function MemoryView() {
  const bots = useAppStore((s) => s.settings?.bots);
  const scopes = useMemo(() => [{ id: 'shared', label: 'Shared by all bots' }, ...(bots ?? []).map((bot) => ({ id: bot.id, label: `${bot.name} only` }))], [bots]);
  const [scope, setScope] = useState<string>('shared');
  const [entries, setEntries] = useState<MemoryEntry[]>([]);
  const [openPath, setOpenPath] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [baseHash, setBaseHash] = useState<string | undefined>(undefined);
  const [baseContent, setBaseContent] = useState('');
  const [message, setMessage] = useState<{ text: string; kind: 'ok' | 'error' | 'conflict' } | null>(null);
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<MemorySearchHit[] | null>(null);
  const [proposals, setProposals] = useState<MemoryProposal[]>([]);
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [resetOpen, setResetOpen] = useState(false);
  const [resetText, setResetText] = useState('');
  const [busy, setBusy] = useState(false);
  /** A file to open once the "Whose memory" choice has changed to the memory it is in. */
  const [jump, setJump] = useState<{ scope: string; path: string } | null>(null);
  const openedOnWaiting = useRef(false);

  const refresh = useCallback(async () => {
    try {
      const [list, waiting] = await Promise.all([window.waivebot.memory.list(scope), window.waivebot.memory.proposals()]);
      setEntries(list);
      setProposals(waiting);
    } catch {
      setMessage({ kind: 'error', text: 'Memory could not be read. Please try again.' });
    }
  }, [scope]);

  useEffect(() => {
    void refresh();
    return window.waivebot.memory.onChanged(() => void refresh());
  }, [refresh]);

  // Another memory was picked: nothing from the previous one stays on screen.
  useEffect(() => {
    setOpenPath(null);
    setDraft('');
    setHits(null);
    // The line that says where a fact was just saved is what brought the owner here; it stays.
    setMessage((current) => (current?.kind === 'ok' && jump?.scope === scope ? current : null));
    setResetOpen(false);
    setResetText('');
    // Depends on `scope` only: `jump` is read as it is at the moment the memory changes.
  }, [scope]);

  // Suggestions are filed under the bot that made them. Opening on "Shared by all bots" while one is waiting
  // for another memory meant accepting it changed nothing the owner could see. Done once, on arrival.
  useEffect(() => {
    if (openedOnWaiting.current || proposals.length === 0) return;
    openedOnWaiting.current = true;
    const first = proposals[0];
    if (first !== undefined && scopes.some((s) => s.id === first.scope)) setScope(first.scope);
  }, [proposals, scopes]);

  const rows: Row[] = useMemo(() => {
    const byPath = new Map(entries.map((entry) => [entry.path, entry]));
    // The three main files are always listed, so an empty one can be opened and started.
    const curated: Row[] = CURATED_FILES.map((path) => ({ path, entry: byPath.get(path) ?? null }));
    const daily: Row[] = entries.filter((entry) => !entry.curated).map((entry) => ({ path: entry.path, entry }));
    return [...curated, ...daily];
  }, [entries]);

  const dirty = openPath !== null && draft !== baseContent;

  const open = async (path: string, keepMessage = false): Promise<void> => {
    if (dirty && path !== openPath) {
      // No pop-up: the text stays where it is until the owner saves it or says to drop it.
      setMessage({ kind: 'error', text: 'You have changes that are not saved. Save them, or choose "Discard changes", before opening another file.' });
      return;
    }
    if (!keepMessage) setMessage(null);
    let entry: MemoryEntry | null;
    try {
      entry = await window.waivebot.memory.read(scope, path);
    } catch {
      setMessage({ kind: 'error', text: 'That file could not be opened.' });
      return;
    }
    setOpenPath(path);
    setDraft(entry?.content ?? '');
    setBaseContent(entry?.content ?? '');
    // A file that does not exist yet is created only if it still does not exist when saving.
    setBaseHash(entry?.hash);
  };

  const save = async (): Promise<void> => {
    if (openPath === null) return;
    setBusy(true);
    try {
      const result = await window.waivebot.memory.write(scope, openPath, draft, baseHash ?? EMPTY_HASH);
      if (result.ok) {
        setBaseContent(result.entry.content);
        setBaseHash(result.entry.hash);
        setMessage({ kind: 'ok', text: 'Saved.' });
      } else if (result.reason === 'conflict') {
        setMessage({
          kind: 'conflict',
          text: 'This file was changed somewhere else while you were editing, so your version was not saved and nothing was overwritten. Copy your changes, then load the newer version.',
        });
      } else if (result.reason === 'too-large') {
        setMessage({ kind: 'error', text: `This is too long to save. Keep it under ${MEMORY_LIMITS.capChars.toLocaleString('en-US')} characters.` });
      } else {
        setMessage({ kind: 'error', text: 'This file cannot be saved here.' });
      }
    } catch {
      setMessage({ kind: 'error', text: 'Saving did not work. Your text is still here; please try again.' });
    } finally {
      setBusy(false);
      void refresh();
    }
  };

  const loadNewer = async (): Promise<void> => {
    if (openPath === null) return;
    const entry = await window.waivebot.memory.read(scope, openPath).catch(() => null);
    setDraft(entry?.content ?? '');
    setBaseContent(entry?.content ?? '');
    setBaseHash(entry?.hash);
    setMessage(null);
  };

  const search = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (query.trim() === '') {
      setHits(null);
      return;
    }
    try {
      setHits(await window.waivebot.memory.search(scope, query.trim()));
    } catch {
      setHits([]);
      setMessage({ kind: 'error', text: 'The search did not work. Please try again.' });
    }
  };

  const factsOf = (proposal: MemoryProposal): string => edits[proposal.id] ?? proposal.facts.join('\n');

  const apply = async (proposal: MemoryProposal): Promise<void> => {
    setBusy(true);
    try {
      const edited = edits[proposal.id];
      const facts = edited === undefined ? undefined : edited.split('\n').map((line) => line.trim()).filter((line) => line !== '');
      const done = await window.waivebot.memory.applyProposal(proposal.id, facts);
      const where = proposal.scope === 'shared' ? 'the memory all bots share' : `${botName(proposal.scope)}’s memory`;
      setMessage(
        done
          ? { kind: 'ok', text: `Saved to ${where}, in “${fileTitle(proposal.path)}”${dirty ? '. Finish the file you are editing, then pick that memory above to see it.' : ', shown below.'}` }
          : { kind: 'error', text: 'Nothing was saved. Either no facts were left, or the file is full: look for a "tidy up" suggestion below and accept that first.' },
      );
      // Show the owner what they just saved: the memory it went into, with that file open.
      if (done && !dirty && scopes.some((s) => s.id === proposal.scope)) {
        setJump({ scope: proposal.scope, path: proposal.path });
        setScope(proposal.scope);
      }
    } catch {
      setMessage({ kind: 'error', text: 'That could not be saved. Nothing was changed.' });
    } finally {
      setBusy(false);
      void refresh();
    }
  };

  // Opens the file a suggestion was saved in, once the page shows the memory it belongs to.
  useEffect(() => {
    if (jump === null || jump.scope !== scope) return;
    setJump(null);
    void open(jump.path, true);
    // `open` reads the memory picked at this moment; it is not a dependency on purpose.
  }, [jump, scope]);

  const reject = async (proposal: MemoryProposal): Promise<void> => {
    try {
      await window.waivebot.memory.rejectProposal(proposal.id);
    } catch {
      setMessage({ kind: 'error', text: 'That could not be removed. Please try again.' });
    }
    void refresh();
  };

  const reset = async (): Promise<void> => {
    if (resetText.trim().toLowerCase() !== RESET_WORD) return;
    setBusy(true);
    try {
      await window.waivebot.memory.reset(scope);
      setOpenPath(null);
      setDraft('');
      setBaseContent('');
      setHits(null);
      setMessage({ kind: 'ok', text: 'This memory is now empty.' });
    } catch {
      setMessage({ kind: 'error', text: 'The memory could not be cleared. Nothing was removed.' });
    } finally {
      setBusy(false);
      setResetOpen(false);
      setResetText('');
      void refresh();
    }
  };

  const exportCopy = async (): Promise<void> => {
    try {
      const folder = await window.waivebot.memory.exportTo(scope);
      if (folder !== null) setMessage({ kind: 'ok', text: `A copy was saved in ${folder}.` });
    } catch {
      setMessage({ kind: 'error', text: 'The copy could not be saved. Pick another folder and try again.' });
    }
  };

  const botName = (id: string): string => (bots ?? []).find((bot) => bot.id === id)?.name ?? id;
  const scopeName = scopes.find((s) => s.id === scope)?.label ?? scope;

  return (
    <section className="feature-view memory-view" data-testid="memory-view">
      <h2>Memory</h2>
      <p className="muted">
        What your bots remember between conversations. It is kept as ordinary text files on this PC. A bot can only suggest things to remember: nothing goes into these files
        until you accept it here.
      </p>

      <div className="row">
        <label className="memory-scope-label">
          Whose memory
          <select data-testid="memory-scope" value={scope} disabled={dirty} title={dirty ? 'Save or discard your changes first.' : undefined} onChange={(e) => setScope(e.target.value)}>
            {scopes.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
        <span className="spacer" />
        <button type="button" data-testid="memory-export" onClick={() => void exportCopy()}>
          Save a copy to a folder…
        </button>
        <button type="button" className="danger" data-testid="memory-reset" onClick={() => setResetOpen(true)}>
          Clear this memory…
        </button>
      </div>

      {resetOpen && (
        <div className="memory-reset-box" data-testid="memory-reset-confirm-box" role="alertdialog" aria-label="Clear this memory">
          <p>
            This removes everything in &quot;{scopeName}&quot;: the notes, the daily logs and any suggestions waiting for it. It cannot be undone. Save a copy first if you might
            want it back. Type <strong>{RESET_WORD}</strong> to go ahead.
          </p>
          <div className="row">
            <input data-testid="memory-reset-input" value={resetText} aria-label={`Type ${RESET_WORD} to confirm`} onChange={(e) => setResetText(e.target.value)} />
            <button type="button" className="danger" data-testid="memory-reset-confirm" disabled={busy || resetText.trim().toLowerCase() !== RESET_WORD} onClick={() => void reset()}>
              Clear it
            </button>
            <button
              type="button"
              data-testid="memory-reset-cancel"
              onClick={() => {
                setResetOpen(false);
                setResetText('');
              }}
            >
              Keep it
            </button>
          </div>
        </div>
      )}

      {message !== null && (
        <p className={`memory-message memory-message-${message.kind}`} data-testid={message.kind === 'conflict' ? 'memory-conflict' : 'memory-message'} role="status">
          {message.text}{' '}
          {message.kind === 'conflict' && (
            <button type="button" data-testid="memory-load-newer" onClick={() => void loadNewer()}>
              Load the newer version
            </button>
          )}
        </p>
      )}

      {proposals.length > 0 && (
        <div className="memory-proposals">
          <h3>Waiting for you ({proposals.length})</h3>
          <ul className="memory-proposal-list">
            {proposals.map((proposal) => (
              <li key={proposal.id} className="memory-proposal" data-testid="memory-proposal" data-kind={proposal.kind}>
                <p className="memory-proposal-head">
                  {proposal.kind === 'consolidate'
                    ? `Tidy up "${fileTitle(proposal.path)}": remove repeats and the oldest notes so the newest fit.`
                    : `${botName(proposal.proposedBy.botId)} suggests remembering this in "${fileTitle(proposal.path)}".`}{' '}
                  <span className="muted">
                    {proposal.scope === 'shared' ? 'Shared memory' : `${botName(proposal.scope)}'s memory`}
                  </span>
                </p>
                <ProposalChange diff={proposal.diff} />
                <label className="memory-proposal-edit">
                  Change the wording if you like (one fact per line):
                  <textarea
                    data-testid="memory-proposal-facts"
                    rows={Math.min(10, Math.max(2, factsOf(proposal).split('\n').length))}
                    value={factsOf(proposal)}
                    onChange={(e) => setEdits((all) => ({ ...all, [proposal.id]: e.target.value }))}
                  />
                </label>
                <div className="row">
                  <button type="button" className="primary" data-testid="memory-apply" disabled={busy} onClick={() => void apply(proposal)}>
                    Save to memory
                  </button>
                  <button type="button" data-testid="memory-reject" disabled={busy} onClick={() => void reject(proposal)}>
                    Do not save
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      <form className="row memory-search-form" onSubmit={(e) => void search(e)}>
        <input
          type="search"
          data-testid="memory-search"
          placeholder="Search this memory and the shared one"
          aria-label="Search memory"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <button type="submit" data-testid="memory-search-go">
          Search
        </button>
      </form>
      {hits !== null && (
        <ul className="memory-hits" data-testid="memory-hits">
          {hits.length === 0 && <li className="muted" data-testid="memory-no-hits">Nothing found.</li>}
          {hits.map((hit, index) => (
            <li key={`${hit.scope}/${hit.path}/${hit.line ?? index}`} className="memory-hit" data-testid="memory-hit">
              <button
                type="button"
                className="ghost memory-hit-open"
                disabled={hit.scope !== scope}
                title={hit.scope !== scope ? 'This is in the shared memory. Pick "Shared by all bots" above to open it.' : 'Open this file'}
                onClick={() => void open(hit.path)}
              >
                {hit.scope === 'shared' && scope !== 'shared' ? 'Shared: ' : ''}
                {fileTitle(hit.path)}
                {hit.line !== undefined ? `, line ${hit.line}` : ''}
              </button>
              <span className="memory-hit-text">{hit.snippet}</span>
            </li>
          ))}
        </ul>
      )}

      <MeaningSection />

      <div className="memory-columns">
        <ul className="memory-files" aria-label="Files in this memory">
          {rows.map((row) => (
            <li key={row.path}>
              <button
                type="button"
                className={row.path === openPath ? 'memory-file memory-file-open' : 'memory-file'}
                data-testid="memory-file"
                data-path={row.path}
                onClick={() => void open(row.path)}
              >
                <span className="memory-file-title">{fileTitle(row.path)}</span>
                <span className="muted memory-file-hint">{FILE_LABELS[row.path]?.hint ?? 'Notes the bot made that day. Found by search only.'}</span>
                <span className="muted memory-file-size">
                  {row.entry === null ? 'Empty' : sizeLabel(row.entry.content.length)}
                  {' · '}
                  <span data-testid="memory-token-cost" title="Roughly how much of the model's working space this file takes when it is used">
                    about {row.entry?.tokenCost ?? 0} tokens
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>

        <div className="memory-editor-pane">
          {openPath === null ? (
            <p className="muted">Pick a file on the left to read or change it.</p>
          ) : (
            <>
              <h3>{fileTitle(openPath)}</h3>
              <textarea
                className="memory-editor"
                data-testid="memory-editor"
                aria-label={`Text of ${fileTitle(openPath)}`}
                spellCheck
                value={draft}
                onChange={(e) => {
                  setDraft(e.target.value);
                  if (message?.kind === 'ok') setMessage(null);
                }}
              />
              <div className="row">
                <button type="button" className="primary" data-testid="memory-save" disabled={busy || !dirty} onClick={() => void save()}>
                  Save
                </button>
                <button
                  type="button"
                  data-testid="memory-discard"
                  disabled={busy || !dirty}
                  onClick={() => {
                    setDraft(baseContent);
                    setMessage(null);
                  }}
                >
                  Discard changes
                </button>
                <span className="muted" data-testid="memory-editor-size">
                  {sizeLabel(draft.length)}
                  {(CURATED_FILES as readonly string[]).includes(openPath) ? ` of ${MEMORY_LIMITS.capChars.toLocaleString('en-US')} allowed` : ''}
                </span>
              </div>
            </>
          )}
        </div>
      </div>
    </section>
  );
}

/** What accepting a suggestion would do to the file, as two plain lists. Text only. */
function ProposalChange({ diff }: { diff: string }) {
  const { added, removed } = changeLines(diff);
  return (
    <div className="memory-proposal-diff" data-testid="memory-proposal-diff">
      {added.length === 0 && removed.length === 0 && <p className="muted">Nothing would change.</p>}
      {added.length > 0 && (
        <>
          <div className="memory-proposal-label">Would be added</div>
          <ul>
            {added.map((line, index) => (
              <li key={`a${index}`}>{line}</li>
            ))}
          </ul>
        </>
      )}
      {removed.length > 0 && (
        <>
          <div className="memory-proposal-label">Would be removed</div>
          <ul>
            {removed.map((line, index) => (
              <li key={`r${index}`}>{line}</li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

/** SHA-256 of an empty text: "I started from a file that did not exist". */
const EMPTY_HASH = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
