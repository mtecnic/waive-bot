import { useState } from 'react';
import type { ConnectorTestResult, HttpApiConnector, HttpOperation } from '../../../../shared/connectors';
import { connectorToolName, operationAccess } from '../../../../shared/connectorTools';
import { testArgs, testFields } from './model';

export interface TestCallPanelProps {
  connector: HttpApiConnector;
  operation: HttpOperation;
  /** Bots that may use this connection; the test runs with the sign-in details of the one chosen. */
  bots: { id: string; name: string }[];
  onClose: () => void;
}

/**
 * Tries one action of a saved connection from the app's own window. A call
 * that would change something is first shown exactly as it would be sent
 * and goes out only after the owner confirms it here.
 */
export function TestCallPanel({ connector, operation, bots, onClose }: TestCallPanelProps) {
  const fields = testFields(operation);
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [botId, setBotId] = useState(bots[0]?.id ?? '');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [result, setResult] = useState<ConnectorTestResult | null>(null);
  const writes = operationAccess(operation) === 'write';

  const run = async (confirmWrite: boolean): Promise<void> => {
    const built = testArgs(fields, typed);
    if (!built.ok) {
      setProblem(built.message);
      return;
    }
    if (botId === '') {
      setProblem('Tick at least one bot under "Bots that may use this" and save, then test as that bot.');
      return;
    }
    setProblem(null);
    setBusy(true);
    try {
      setResult(await window.waivebot.connectors.testCall({ connectorId: connector.id, botId, tool: connectorToolName(connector.id, operation.name), args: built.args, ...(confirmWrite ? { confirmWrite: true } : {}) }));
    } catch {
      setResult({ ok: false, message: 'The test could not be run. Please try again.' });
    } finally {
      setBusy(false);
    }
  };

  // Editing a value after the request was shown means the request shown is no longer the one that would be sent.
  const edit = (name: string, value: string): void => {
    setTyped((current) => ({ ...current, [name]: value }));
    if (result?.needsConfirm === true) setResult(null);
  };

  return (
    <div className="connector-test" data-testid="connector-test-panel">
      <div className="row">
        <strong>
          Try “{operation.name}” <span className="mono">({operation.method} {operation.path})</span>
        </strong>
        <span className="spacer" />
        <button type="button" className="ghost" onClick={onClose}>
          Close
        </button>
      </div>
      {bots.length > 1 && (
        <label className="connector-field">
          Test as
          <select value={botId} onChange={(e) => setBotId(e.target.value)}>
            {bots.map((bot) => (
              <option key={bot.id} value={bot.id}>
                {bot.name}
              </option>
            ))}
          </select>
          <span className="muted">Each bot has its own sign-in details for this connection.</span>
        </label>
      )}
      {fields.map((field) => (
        <label key={field.name} className="connector-field">
          {field.label}
          {field.required ? '' : ' (optional)'}
          {field.kind === 'json' ? (
            <textarea rows={4} data-testid={`connector-test-arg-${field.name}`} value={typed[field.name] ?? ''} spellCheck={false} onChange={(e) => edit(field.name, e.target.value)} />
          ) : (
            <input data-testid={`connector-test-arg-${field.name}`} value={typed[field.name] ?? ''} autoComplete="off" onChange={(e) => edit(field.name, e.target.value)} />
          )}
          {field.hint !== undefined && <span className="muted">{field.hint}</span>}
        </label>
      ))}
      <div className="row">
        <button type="button" data-testid="connector-test-run" disabled={busy} onClick={() => void run(false)}>
          {writes ? 'Show what would be sent' : 'Run the test'}
        </button>
        {busy && <span className="muted">Asking the service…</span>}
      </div>
      {problem !== null && (
        <p className="connector-error" role="alert">
          {problem}
        </p>
      )}
      {result !== null && (
        <div className={result.ok ? 'connector-result connector-result-ok' : 'connector-result'} data-testid="connector-test-result">
          <p role="status">{result.message}</p>
          {result.request !== undefined && (
            <>
              <h5>{result.needsConfirm === true ? 'This is exactly what would be sent' : 'What was sent'}</h5>
              <pre className="mono" data-testid="connector-test-request">
                {result.request.method} {result.request.url}
                {'\n'}
                {Object.entries(result.request.headers)
                  .map(([name, value]) => `${name}: ${value}`)
                  .join('\n')}
                {result.request.body !== undefined ? `\n\n${result.request.body}` : ''}
              </pre>
              {operation.bodyEncoding === 'form' && result.request.body !== undefined && (
                <p className="muted" data-testid="connector-test-form-note">
                  The content is sent as a web form. The last line above is the content exactly as it leaves, character for character.
                </p>
              )}
              <p className="muted">Sign-in details are added by the app when the request leaves, and are never shown here.</p>
            </>
          )}
          {result.needsConfirm === true && (
            <button type="button" className="primary" data-testid="connector-test-confirm" disabled={busy} onClick={() => void run(true)}>
              Send it: this changes something in the service
            </button>
          )}
          {result.response !== undefined && (
            <>
              <h5>
                What came back (HTTP {result.response.status}
                {result.durationMs !== undefined ? `, ${result.durationMs} ms` : ''})
              </h5>
              <pre className="mono" data-testid="connector-test-response">
                {result.response.body === '' ? '(nothing)' : result.response.body}
              </pre>
              {result.response.truncated && <p className="muted">Only the first part of the answer is shown.</p>}
            </>
          )}
        </div>
      )}
    </div>
  );
}
