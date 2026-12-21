import React, { useEffect, useMemo, useRef, useState } from 'react';
import { RecurringExpenses } from './ManualTransactions';
import type { Account, ApiLoader, Category } from './types';

export type AccountsViewProps = {
  accounts: Account[];
  categories: Category[];
  plaid: any;
  revision: number;
  load: ApiLoader;
  onSaved: (message: string) => Promise<void>;
  onConnectPlaid: () => Promise<void>;
  onSyncPlaid: (connectionId: string) => Promise<void>;
  onOpenAdd: () => void;
};

const money = (minor: number) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(minor / 100);

export function formatUtcTimestamp(value: string): string {
  const normalized = /[zZ]|[+-]\d{2}:?\d{2}$/.test(value) ? value : `${value}Z`;
  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleString();
}

export default function AccountsView({
  accounts,
  categories,
  plaid,
  revision,
  load,
  onSaved,
  onConnectPlaid,
  onSyncPlaid,
  onOpenAdd,
}: AccountsViewProps) {
  const [syncingId, setSyncingId] = useState('');
  const [connecting, setConnecting] = useState(false);

  // CSV Import state
  const [uploadAccount, setUploadAccount] = useState(accounts[0]?.id || '');
  const [upload, setUpload] = useState<File | null>(null);
  const [importPreview, setImportPreview] = useState<any>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [commitBusy, setCommitBusy] = useState(false);
  const [importError, setImportError] = useState('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!uploadAccount && accounts.length > 0) {
      setUploadAccount(accounts[0].id);
    }
  }, [accounts, uploadAccount]);

  const connections: any[] = Array.isArray(plaid?.connections) ? plaid.connections : [];

  const manualAccounts = useMemo(() => {
    const plaidAccountNames = new Set(
      connections.flatMap((c: any) =>
        Array.isArray(c?.accounts)
          ? c.accounts.map((a: any) => a?.name).filter(Boolean)
          : [],
      ),
    );
    return accounts.filter(a => !plaidAccountNames.has(a.name));
  }, [accounts, connections]);

  async function handleConnect() {
    if (connecting) return;
    setConnecting(true);
    try {
      await onConnectPlaid();
    } finally {
      setConnecting(false);
    }
  }

  async function handleSync(connectionId: string) {
    if (syncingId) return;
    setSyncingId(connectionId);
    try {
      await onSyncPlaid(connectionId);
    } finally {
      setSyncingId('');
    }
  }

  async function previewCsv(e: React.FormEvent) {
    e.preventDefault();
    if (!upload || !uploadAccount || previewBusy) return;
    setPreviewBusy(true);
    setImportError('');
    try {
      const form = new FormData();
      form.set('file', upload);
      const res = await load(`/imports/csv?account_id=${encodeURIComponent(uploadAccount)}`, {
        method: 'POST',
        body: form,
      });
      setImportPreview(res.data);
    } catch (err) {
      setImportError((err as Error).message);
    } finally {
      setPreviewBusy(false);
    }
  }

  async function commitCsv() {
    if (!importPreview || commitBusy) return;
    setCommitBusy(true);
    setImportError('');
    try {
      const res = await load(
        `/imports/${encodeURIComponent(importPreview.import_id)}/commit`,
        { method: 'POST', body: '{}' },
      );
      const created = res?.data?.created ?? 0;
      setImportPreview(null);
      setUpload(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
      await onSaved(`Imported ${created} transaction${created === 1 ? '' : 's'}`);
    } catch (err) {
      setImportError((err as Error).message);
    } finally {
      setCommitBusy(false);
    }
  }

  return (
    <div className="accounts-view">
      <section className="panel" aria-label="Connected banks and accounts">
        <div className="panel-head">
          <div>
            <h2>Connected banks &amp; accounts</h2>
            <p>Manage Plaid bank feeds and local household accounts.</p>
          </div>
          <button
            type="button"
            className="primary"
            disabled={connecting}
            onClick={() => void handleConnect()}
          >
            {connecting
              ? 'Opening Plaid…'
              : connections.length > 0
                ? 'Link another bank'
                : 'Connect accounts'}
          </button>
        </div>

        <div className="bento-grid" style={{ marginBottom: 0 }}>
          <div>
            <div className="eyebrow" style={{ marginBottom: 10 }}>
              BANK CONNECTIONS
            </div>
            {connections.length > 0 ? (
              connections.map((conn: any) => {
                const busy = syncingId === conn.id;
                const linkedAccounts = Array.isArray(conn.accounts) ? conn.accounts : [];
                return (
                  <div className="connection-card" key={conn.id}>
                    <div>
                      <strong>{conn.institution_name}</strong>
                      <small>
                        {linkedAccounts.length > 0
                          ? linkedAccounts
                              .map(
                                (a: any) =>
                                  `${a.subtype || a.name || 'account'} ····${a.mask || '—'}`,
                              )
                              .join(' · ')
                          : 'No accounts mapped'}
                      </small>
                      <small>
                        {conn.update_status || conn.state}
                        {conn.last_success_at
                          ? ` · synced ${formatUtcTimestamp(conn.last_success_at)}`
                          : ''}
                      </small>
                    </div>
                    <button
                      type="button"
                      className="secondary"
                      disabled={Boolean(syncingId)}
                      onClick={() => void handleSync(conn.id)}
                    >
                      {busy ? 'Syncing…' : 'Sync now'}
                    </button>
                  </div>
                );
              })
            ) : (
              <div className="empty">No Plaid banks connected yet.</div>
            )}

            <div className="coverage-note">
              {plaid?.configured
                ? 'Plaid Trial ready · 365 days requested on initial link · 10 lifetime Items. Removing a bank login does not restore a Trial slot.'
                : '365 days requested on initial link · 10 lifetime Items. Add your Plaid Trial Production keys locally on this VM to enable secure linking.'}
            </div>
          </div>

          <div>
            <div className="eyebrow" style={{ marginBottom: 10 }}>
              LOCAL &amp; MANUAL ACCOUNTS
            </div>
            {manualAccounts.length > 0 ? (
              <div>
                {manualAccounts.map(account => (
                  <div className="connection-card" key={account.id}>
                    <div>
                      <strong>{account.name}</strong>
                      <small>
                        {account.owner} · {account.kind} · Local only (no Plaid feed)
                      </small>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <p className="tiny">
                All current accounts are linked via Plaid. You can create a local-only manual
                account inside the Add transaction dialog.
              </p>
            )}
          </div>
        </div>
      </section>

      <section className="panel" aria-label="Monthly manual payments">
        <div className="panel-head">
          <div>
            <h2>Monthly manual payments</h2>
            <p>Recurring household expenses tracked without a bank feed.</p>
          </div>
          <button type="button" className="secondary" onClick={onOpenAdd}>
            + New recurring
          </button>
        </div>
        <RecurringExpenses
          categories={categories}
          revision={revision}
          load={load}
          onSaved={onSaved}
        />
      </section>

      <section className="panel" aria-label="Import transactions from CSV">
        <div className="panel-head">
          <div>
            <h2>Import transactions (CSV)</h2>
            <p>
              CSV with date, amount, and description columns. Amounts use signed Clonarch
              convention: negative purchase, positive income/refund.
            </p>
          </div>
        </div>

        <form className="import-form" onSubmit={previewCsv}>
          <select
            aria-label="Target account for CSV import"
            value={uploadAccount}
            disabled={previewBusy || commitBusy}
            onChange={e => {
              setUploadAccount(e.target.value);
              setImportPreview(null);
            }}
          >
            {!accounts.length && <option value="">No accounts available</option>}
            {accounts.map(a => (
              <option key={a.id} value={a.id}>
                {a.name} · {a.owner}
              </option>
            ))}
          </select>
          <input
            ref={fileInputRef}
            type="file"
            accept=".csv,text/csv"
            disabled={previewBusy || commitBusy}
            onChange={e => {
              setUpload(e.target.files?.[0] || null);
              setImportPreview(null);
              setImportError('');
            }}
          />
          <button
            type="submit"
            className="primary"
            disabled={!upload || !uploadAccount || previewBusy || commitBusy}
          >
            {previewBusy ? 'Previewing…' : 'Preview CSV'}
          </button>
        </form>

        {importError && (
          <p className="error-text" role="alert">
            {importError}
          </p>
        )}

        {importPreview && (
          <div className="import-preview" role="region" aria-label="CSV import preview">
            <strong>
              {importPreview.account_name}: {importPreview.candidate_count} rows ready ·{' '}
              {importPreview.error_count} errors
            </strong>
            <p>
              {importPreview.warning ||
                'Check the amount signs and sample rows before committing.'}
            </p>
            {Array.isArray(importPreview.sample) && importPreview.sample.length > 0 && (
              <div className="preview-rows">
                {importPreview.sample.slice(0, 5).map((r: any) => (
                  <span key={r.row}>
                    Row {r.row} · {r.purchase_date} · {money(r.amount_minor)} · {r.description}
                  </span>
                ))}
              </div>
            )}
            {importPreview.error_count > 0 ? (
              <p className="error-text">
                No rows imported because at least one row is invalid. Correct the file and upload
                again.
              </p>
            ) : (
              <div className="suggestion-actions">
                <button
                  type="button"
                  className="primary"
                  disabled={commitBusy}
                  onClick={() => void commitCsv()}
                >
                  {commitBusy
                    ? 'Committing…'
                    : `Commit ${importPreview.candidate_count} rows`}
                </button>
                <button
                  type="button"
                  className="secondary"
                  disabled={commitBusy}
                  onClick={() => setImportPreview(null)}
                >
                  Cancel
                </button>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
