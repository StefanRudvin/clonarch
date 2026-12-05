import React, { useEffect, useState } from 'react';
import TransactionList, { type Tx } from './TransactionList';
import './transaction-search.css';

type Criteria = { query: string; mode: 'text' | 'regex'; offset: number; hide_non_expenses: boolean; uncategorized: boolean };
type Result = { items: Tx[]; total: number; offset: number; limit: number };
const PAGE_SIZE = 50;

export default function TransactionSearch({ categories, load, revision, onUpdate, onDelete, onAllocate, refreshOnMutation = true }: {
  categories: Map<string, string>; load: (path: string, options?: RequestInit) => Promise<any>; revision: number;
  onUpdate: (tx: Tx, patch: object) => Promise<void>; onDelete: (tx: Tx) => Promise<void>; onAllocate: (tx: Tx) => void;
  refreshOnMutation?: boolean;
}) {
  const [query, setQuery] = useState(''), [mode, setMode] = useState<'text' | 'regex'>('text');
  const [criteria, setCriteria] = useState<Criteria>({ query: '', mode: 'text', offset: 0, hide_non_expenses: false, uncategorized: false });
  const [result, setResult] = useState<Result | null>(null), [error, setError] = useState('');
  const [busy, setBusy] = useState(true), [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setBusy(true); setError('');
    load('/transactions/search', { method: 'POST', signal: controller.signal, body: JSON.stringify({ ...criteria, limit: PAGE_SIZE }) })
      .then(response => {
        if (controller.signal.aborted) return;
        const data = response.data as Result;
        if (criteria.offset > 0 && criteria.offset >= data.total) {
          setCriteria(previous => ({ ...previous, offset: Math.floor(Math.max(0, data.total - 1) / PAGE_SIZE) * PAGE_SIZE }));
        } else setResult(data);
      })
      .catch(e => { if (!controller.signal.aborted) { setResult(null); setError(e.message); } })
      .finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [criteria, load, revision, attempt]);

  function search(event: React.FormEvent) {
    event.preventDefault();
    setCriteria(previous => ({ ...previous, query, mode, offset: 0 }));
  }
  async function update(tx: Tx, patch: object) {
    await onUpdate(tx, patch);
    if (refreshOnMutation) setAttempt(value => value + 1);
  }
  async function remove(tx: Tx) {
    await onDelete(tx);
    if (refreshOnMutation) setAttempt(value => value + 1);
  }
  return <section className="panel search-view" aria-label="All-month transaction search">
    <div className="panel-head"><div><h2>Search all transactions</h2><p>All months · posted records only · newest purchase date first</p></div><button className="text-button" onClick={() => setAttempt(value => value + 1)}>Refresh results</button></div>
    <form className="global-search-form" onSubmit={search}>
      <label>Search all transactions<input type="search" maxLength={512} value={query} onChange={e => setQuery(e.target.value)} placeholder="Merchant, description, category, account, date or amount…" aria-describedby="search-help"/></label>
      <label>Match mode<select value={mode} onChange={e => setMode(e.target.value as Criteria['mode'])}><option value="text">Plain text</option><option value="regex">Regex (RE2)</option></select></label>
      <button className="primary" type="submit">Search</button>
    </form>
    <p className="tiny" id="search-help">Case-insensitive. Plain text requires every word; regex matches within any searchable field (e.g. <code>cava|marshall</code>). No <code>.*</code> needed around keywords. Empty search shows all posted transactions. Lookaround/backreferences are not supported.</p>
    <div className="list-filters"><label className="hide-toggle"><input type="checkbox" checked={criteria.hide_non_expenses} onChange={e => setCriteria(previous => ({ ...previous, offset: 0, hide_non_expenses: e.target.checked }))}/>Hide transfers, income &amp; interest</label><label className="hide-toggle"><input type="checkbox" checked={criteria.uncategorized} onChange={e => setCriteria(previous => ({ ...previous, offset: 0, uncategorized: e.target.checked }))}/>Only uncategorized</label></div>
    <p className="tiny">Change category, regular/exceptional spending type or transaction kind directly in the results. Manual entries can also be deleted. These are individual edits, not bulk changes or recurring-template edits.</p>
    <div aria-busy={busy}>
      {busy && !result && <div className="empty" role="status">Searching all months…</div>}
      {error && <div className="error-text" role="alert">{error} <button className="text-button" onClick={() => setAttempt(value => value + 1)}>Retry search</button></div>}
      {result && <>
        <p className="search-count" role="status">{result.total ? `Showing ${result.offset + 1}–${Math.min(result.offset + result.items.length, result.total)} of ${result.total} matches` : 'No matching transactions'} · all months{busy ? ' · Updating…' : ''}</p>
        <TransactionList rows={result.items} categories={categories} onUpdate={update} onAllocate={onAllocate} onDelete={remove} showFilters={false} showYear emptyMessage="No transactions match this search. Try a different keyword, pattern or filter."/>
      </>}
    </div>
    <nav className="search-pagination" aria-label="Search result pages">
      <button className="secondary" disabled={busy || !result || criteria.offset === 0} onClick={() => setCriteria(previous => ({ ...previous, offset: Math.max(0, previous.offset - PAGE_SIZE) }))}>Previous page</button>
      <span>{result ? `Page ${Math.floor(criteria.offset / PAGE_SIZE) + 1} of ${Math.max(1, Math.ceil(result.total / PAGE_SIZE))}` : ''}</span>
      <button className="secondary" disabled={busy || !result || criteria.offset + PAGE_SIZE >= result.total} onClick={() => setCriteria(previous => ({ ...previous, offset: previous.offset + PAGE_SIZE }))}>Next page</button>
    </nav>
    <p className="tiny">Results are refreshed after edits. Pages can shift when transactions change; use Refresh results to reload. Pending, removed and deleted records are excluded.</p>
  </section>;
}
