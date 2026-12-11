import { useEffect, useMemo, useState } from 'react';
import type { ConnectorTestResult, ConnectorVerifyResult, DatabaseConnector, DbSchema } from '../../../../shared/connectors';
import { connectorToolName, connectorToolNames, DB_TOOL_QUERY } from '../../../../shared/connectors';
import { useAppStore } from '../../state/appStore';
import { cellText, certificateLines, COPY, EMPTY_SECRETS, secretInputOf } from './dbCopy';
import type { SecretDraft } from './dbCopy';
import './databases.css';

export interface DatabaseToolsProps {
  connector: DatabaseConnector;
  /**
   * Given by a screen that can save the connection: stores the one certificate the owner chose to trust.
   * When absent, a certificate that could not be checked is shown without the choice.
   */
  onTrustCertificate?: (sha256: string) => void;
}

/** A server certificate that was refused, laid out for comparing, with the choice to trust exactly that one. */
export function CertificateChoice({ result, onTrust }: { result: ConnectorVerifyResult; onTrust?: ((sha256: string) => void) | undefined }) {
  const certificate = result.certificate;
  if (certificate === undefined) return null;
  return (
    <div className="db-advice db-fingerprint" data-testid="db-cert">
      <strong>{COPY.certTitle}</strong>
      {result.certificateChanged === true && (
        <p className="db-warning" data-testid="db-cert-changed">
          {COPY.certChanged}
        </p>
      )}
      <p>{COPY.certBody}</p>
      <table className="db-columns">
        <tbody>
          {certificateLines(certificate).map((line) => (
            <tr key={line.label}>
              <td className="muted">{line.label}</td>
              <td>
                <code>{line.value}</code>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {onTrust !== undefined && (
        <>
          <p className="muted">{COPY.certAfter}</p>
          <div className="db-row">
            <button type="button" data-testid="db-cert-trust" onClick={() => onTrust(certificate.sha256)}>
              {COPY.certTrust}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/** The tables of a database, each with its columns, types and keys. */
export function SchemaList({ schema }: { schema: DbSchema }) {
  if (schema.tables.length === 0) {
    return (
      <p className="muted" data-testid="db-schema">
        The database answered: it has no tables this login can see.
      </p>
    );
  }
  return (
    <div className="db-schema" data-testid="db-schema">
      {schema.tables.map((table) => {
        const name = table.schema !== undefined ? `${table.schema}.${table.name}` : table.name;
        return (
          <details key={name} className="db-table" data-testid={`db-schema-table-${name}`}>
            <summary>
              {name} <span className="muted">({table.columns.length} {table.columns.length === 1 ? 'column' : 'columns'})</span>
            </summary>
            <table className="db-columns">
              <tbody>
                {table.columns.map((column) => (
                  <tr key={column.name}>
                    <td>{column.name}</td>
                    <td className="muted">{column.type}</td>
                    <td className="muted">
                      {[column.primaryKey ? 'key' : column.nullable ? 'may be empty' : 'required', column.references !== undefined ? `links to ${column.references}` : ''].filter((part) => part !== '').join(', ')}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        );
      })}
      {schema.truncated && <p className="muted">The list was cut: the database has more tables or columns than are shown.</p>}
    </div>
  );
}

/** The answer to a question tried by the owner: what happened in words, then the rows as a plain table. */
export function ResultTable({ result }: { result: ConnectorTestResult }) {
  return (
    <div className="db-result" data-testid="db-query-result">
      <p className={result.ok ? 'db-ok' : 'db-warning'} data-testid="db-query-message">
        {result.message}
      </p>
      {result.rows !== undefined && result.rows.columns.length > 0 && (
        <div className="db-result-scroll">
          <table className="db-rows">
            <thead>
              <tr>
                {result.rows.columns.map((column, index) => (
                  <th key={`${index}-${column}`}>{column}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {result.rows.rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {row.map((value, index) => (
                    // Whatever a row holds is shown as text. It is data from the database, never markup or an instruction.
                    <td key={index} className={value === null ? 'muted' : undefined}>
                      {cellText(value)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {result.rows?.truncated === true && <p className="muted">Only the first rows are shown: the result was cut at this connection’s row limit.</p>}
    </div>
  );
}

/**
 * What the owner can do with a saved database connection: enter its sign-in
 * details, check it, look at its tables, and try a read-only question.
 */
export function DatabaseTools({ connector, onTrustCertificate }: DatabaseToolsProps) {
  const settings = useAppStore((state) => state.settings);
  // Sign-in details are kept per bot, and only a bot that has this connection switched on is handed them.
  const bots = useMemo(() => {
    const names = new Set(connectorToolNames(connector));
    return (settings?.bots ?? []).filter((bot) => bot.tools.some((tool) => names.has(tool)));
  }, [settings, connector]);
  const [botId, setBotId] = useState('');
  const activeBot = bots.find((bot) => bot.id === botId)?.id ?? bots[0]?.id ?? '';
  const [secrets, setSecrets] = useState<SecretDraft>(EMPTY_SECRETS);
  const [hasSecret, setHasSecret] = useState<boolean | null>(null);
  const [status, setStatus] = useState<ConnectorVerifyResult | null>(null);
  const [schema, setSchema] = useState<DbSchema | null>(null);
  const [sql, setSql] = useState('');
  const [result, setResult] = useState<ConnectorTestResult | null>(null);
  const [busy, setBusy] = useState<'' | 'secret' | 'verify' | 'schema' | 'query'>('');

  const server = connector.engine !== 'sqlite';

  useEffect(() => {
    let current = true;
    setHasSecret(null);
    if (activeBot === '' || !server) return undefined;
    window.waivebot.connectors.hasSecret(connector.id, activeBot).then(
      (has) => current && setHasSecret(has),
      () => current && setHasSecret(null),
    );
    return () => {
      current = false;
    };
  }, [connector.id, activeBot, server]);

  const run = async (what: typeof busy, work: () => Promise<void>): Promise<void> => {
    setBusy(what);
    try {
      await work();
    } catch {
      setStatus({ ok: false, message: 'That could not be done. Try again.' });
    } finally {
      setBusy('');
    }
  };

  const saveSecrets = (): Promise<void> =>
    run('secret', async () => {
      const input = secretInputOf(secrets);
      if (input === null) return;
      await window.waivebot.connectors.setSecret(connector.id, activeBot, input);
      setSecrets(EMPTY_SECRETS);
      setHasSecret(true);
      setStatus({ ok: true, message: 'Saved in the app’s safe.' });
    });
  const verify = (): Promise<void> => run('verify', async () => setStatus(await window.waivebot.connectors.verify(connector.id, activeBot)));
  const showTables = (): Promise<void> =>
    run('schema', async () => {
      const answer = await window.waivebot.connectors.dbSchema(connector.id, activeBot);
      if (answer.ok) {
        setSchema(answer.schema);
        setStatus(null);
      } else {
        setSchema(null);
        setStatus({ ok: false, message: answer.message });
      }
    });
  const ask = (): Promise<void> =>
    run('query', async () => {
      setResult(await window.waivebot.connectors.testCall({ connectorId: connector.id, botId: activeBot, tool: connectorToolName(connector.id, DB_TOOL_QUERY), args: { sql } }));
    });

  if (activeBot === '') {
    return (
      <section className="db-tools" data-testid="db-tools">
        <p className="muted" data-testid="db-no-bot">
          {COPY.noBot}
        </p>
      </section>
    );
  }

  return (
    <section className="db-tools" data-testid="db-tools">
      {bots.length > 1 && (
        <label className="db-field">
          <span>Try it as</span>
          <select data-testid="db-bot" value={activeBot} onChange={(e) => setBotId(e.target.value)}>
            {bots.map((bot) => (
              <option key={bot.id} value={bot.id}>
                {bot.name}
              </option>
            ))}
          </select>
        </label>
      )}

      {server && (
        <fieldset className="db-tunnel">
          <legend>Sign-in details</legend>
          <p className="muted">
            Kept in the app’s safe for this bot only, and never shown again. {hasSecret === true ? 'Details are saved; fill in a field only to replace it.' : hasSecret === false ? 'Nothing is saved yet.' : ''}
          </p>
          <label className="db-field">
            <span>Database password</span>
            <input data-testid="db-secret-password" type="password" autoComplete="off" value={secrets.dbPassword} onChange={(e) => setSecrets({ ...secrets, dbPassword: e.target.value })} />
          </label>
          {connector.tunnel?.auth === 'key' && (
            <>
              <label className="db-field">
                <span>Private key for the computer in between (paste it, or choose the file)</span>
                <textarea data-testid="db-secret-key" className="db-key" rows={4} spellCheck={false} autoComplete="off" value={secrets.tunnelKey} onChange={(e) => setSecrets({ ...secrets, tunnelKey: e.target.value })} />
              </label>
              <div className="db-row">
                <button
                  type="button"
                  data-testid="db-secret-key-pick"
                  onClick={() =>
                    void window.waivebot.connectors.pickFile('ssh-key').then(
                      (picked) => picked?.text !== undefined && setSecrets((current) => ({ ...current, tunnelKey: picked.text ?? '' })),
                      () => undefined,
                    )
                  }
                >
                  Choose key file…
                </button>
              </div>
              <label className="db-field">
                <span>Passphrase of the key, if it has one</span>
                <input data-testid="db-secret-passphrase" type="password" autoComplete="off" value={secrets.tunnelPassphrase} onChange={(e) => setSecrets({ ...secrets, tunnelPassphrase: e.target.value })} />
              </label>
            </>
          )}
          {connector.tunnel?.auth === 'password' && (
            <label className="db-field">
              <span>Password for the computer in between</span>
              <input data-testid="db-secret-tunnel-password" type="password" autoComplete="off" value={secrets.tunnelPassword} onChange={(e) => setSecrets({ ...secrets, tunnelPassword: e.target.value })} />
            </label>
          )}
          <div className="db-row">
            <button type="button" data-testid="db-secret-save" disabled={busy !== '' || secretInputOf(secrets) === null} onClick={() => void saveSecrets()}>
              Save sign-in details
            </button>
          </div>
        </fieldset>
      )}

      <div className="db-row">
        <button type="button" data-testid="db-verify" disabled={busy !== ''} onClick={() => void verify()}>
          {busy === 'verify' ? 'Checking…' : 'Check the connection'}
        </button>
        <button type="button" data-testid="db-schema-load" disabled={busy !== ''} onClick={() => void showTables()}>
          {busy === 'schema' ? 'Reading…' : 'Show the tables'}
        </button>
      </div>
      {status !== null && (
        <p className={status.ok ? 'db-ok' : 'db-warning'} data-testid="db-status">
          {status.message}
        </p>
      )}
      {status !== null && (
        <CertificateChoice
          result={status}
          onTrust={
            onTrustCertificate === undefined
              ? undefined
              : (sha256) => {
                  onTrustCertificate(sha256);
                  setStatus({ ok: true, message: COPY.certTrusted });
                  setHasSecret(false);
                }
          }
        />
      )}
      {schema !== null && <SchemaList schema={schema} />}

      <label className="db-field">
        <span>Try a question (read-only)</span>
        <textarea data-testid="db-query-input" className="db-key" rows={3} spellCheck={false} value={sql} placeholder="SELECT * FROM … LIMIT 10" onChange={(e) => setSql(e.target.value)} />
        <span className="muted">Only a single SELECT runs here. Anything that would change the database is refused.</span>
      </label>
      <div className="db-row">
        <button type="button" data-testid="db-query-run" disabled={busy !== '' || sql.trim() === ''} onClick={() => void ask()}>
          {busy === 'query' ? 'Asking…' : 'Ask the database'}
        </button>
      </div>
      {result !== null && <ResultTable result={result} />}
    </section>
  );
}
