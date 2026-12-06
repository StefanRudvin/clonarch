import React, { useEffect, useState } from 'react';
import './ai-suggestions.css';

export type AISuggestionSample = {
  id: string; purchase_date: string; amount_minor: number;
  description: string; merchant: string | null; account_name: string; category: string;
};

export type AISuggestionItem = {
  id: string; name: string; pattern: string;
  category_id: string | null; category: string;
  spend_type: 'regular' | 'exceptional'; kind: string | null;
  rationale: string; confidence: 'high' | 'medium';
  source_model: string | null; status: string;
  created_at: string | null;
  match_uncategorized_count: number; match_same_category_count: number; conflict_count: number;
  sample_transactions: AISuggestionSample[];
};

type Category = { id: string; name: string };
type Draft = { name: string; pattern: string; category_id: string; spend_type: 'regular' | 'exceptional'; kind: string };

const money = (minor: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(minor / 100);

export default function AISuggestions({ categories, load, revision, onChanged }: {
  categories: Category[];
  load: (path: string, options?: RequestInit) => Promise<any>;
  revision: number;
  onChanged: (message: string) => Promise<void>;
}) {
  const [items, setItems] = useState<AISuggestionItem[]>([]);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState('');
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    load('/ai-suggestions?status=pending', { signal: controller.signal })
      .then(res => {
        if (controller.signal.aborted) return;
        const rows = (res.data || []) as AISuggestionItem[];
        setItems(rows);
        setDrafts(previous => Object.fromEntries(rows.map(row => [row.id, previous[row.id] ?? {
          name: row.name,
          pattern: row.pattern,
          category_id: row.category_id || '',
          spend_type: row.spend_type,
          kind: row.kind || '',
        }])));
      })
      .catch(e => { if (!controller.signal.aborted) setError((e as Error).message); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [load, revision, attempt]);

  function updateDraft(id: string, key: keyof Draft, value: string) {
    setDrafts(previous => ({ ...previous, [id]: { ...previous[id], [key]: value } }));
  }

  async function approve(item: AISuggestionItem) {
    if (busyId) return;
    const draft = drafts[item.id] ?? {
      name: item.name, pattern: item.pattern, category_id: item.category_id || '',
      spend_type: item.spend_type, kind: item.kind || '',
    };
    setBusyId(item.id);
    setError('');
    try {
      const res = await load(`/ai-suggestions/${encodeURIComponent(item.id)}/approve`, {
        method: 'POST',
        body: JSON.stringify({
          name: draft.name,
          pattern: draft.pattern,
          category_id: draft.category_id || null,
          spend_type: draft.spend_type,
          kind: draft.kind || null,
        }),
      });
      window.dispatchEvent(new Event('clonarch-rules-changed'));
      const changed = res.data?.changed ?? 0;
      await onChanged(`Approved “${draft.name}” and updated ${changed} transaction${changed === 1 ? '' : 's'} in history.`);
      setAttempt(v => v + 1);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusyId('');
    }
  }

  async function dismiss(item: AISuggestionItem) {
    if (busyId) return;
    setBusyId(item.id);
    setError('');
    try {
      await load(`/ai-suggestions/${encodeURIComponent(item.id)}/dismiss`, { method: 'POST', body: '{}' });
      await onChanged(`Dismissed “${item.name}”. It will not be suggested again.`);
      setAttempt(v => v + 1);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusyId('');
    }
  }

  async function approveAll() {
    if (busyId || !items.length) return;
    const conflictTotal = items.reduce((sum, item) => sum + item.conflict_count, 0);
    const conflictNote = conflictTotal > 0 ? ` Note: ${conflictTotal} already-categorized transaction(s) would be recategorized.` : '';
    if (!window.confirm(`Approve all ${items.length} suggested rule${items.length === 1 ? '' : 's'} and apply them to history?${conflictNote}`)) return;
    setBusyId('__all__');
    setError('');
    try {
      const res = await load('/ai-suggestions/approve-all', { method: 'POST', body: '{}' });
      window.dispatchEvent(new Event('clonarch-rules-changed'));
      const approved = res.data?.approved ?? items.length;
      const changed = res.data?.changed ?? 0;
      await onChanged(`Approved ${approved} rule${approved === 1 ? '' : 's'} and updated ${changed} transaction${changed === 1 ? '' : 's'} in history.`);
      setAttempt(v => v + 1);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusyId('');
    }
  }

  return <section className="panel" aria-label="AI suggested rules">
    <div className="panel-head">
      <div>
        <h2>AI-suggested rules</h2>
        <p>Review merchant rules proposed by background runs. Approving creates the rule and automatically categorizes matching history.</p>
      </div>
      <div className="ai-suggestions-head-actions">
        {items.length > 1 && <button className="primary" disabled={Boolean(busyId)} onClick={() => void approveAll()}>{busyId === '__all__' ? 'Approving…' : `Approve all (${items.length})`}</button>}
        <button className="text-button" disabled={Boolean(busyId)} onClick={() => setAttempt(v => v + 1)}>Refresh</button>
      </div>
    </div>

    {error && <div className="error-text" role="alert">{error} <button className="text-button" onClick={() => setAttempt(v => v + 1)}>Retry</button></div>}
    {loading && !items.length ? <div className="empty" role="status">Loading suggestions…</div> : !items.length && !error ? (
      <div className="empty">No pending rule suggestions right now. Periodic background runs will place new merchant proposals here for your approval.</div>
    ) : (
      <div className="ai-suggestion-list">
        {items.map(item => {
          const draft = drafts[item.id] ?? {
            name: item.name, pattern: item.pattern, category_id: item.category_id || '',
            spend_type: item.spend_type, kind: item.kind || '',
          };
          const busy = busyId === item.id || busyId === '__all__';
          return <article className="ai-card" key={item.id} aria-label={`Suggested rule: ${item.name}`}>
            <div className="ai-card-head">
              <div>
                <strong>{item.name}</strong>
                {item.source_model && <div className="tiny">Proposed by {item.source_model}</div>}
              </div>
              <div className="ai-badges">
                <span className={`ai-pill ${item.confidence}`}>{item.confidence} confidence</span>
                <span className="ai-pill">Matches {item.match_uncategorized_count} uncategorized</span>
                {item.conflict_count > 0 && <span className="ai-pill conflict">{item.conflict_count} conflict{item.conflict_count === 1 ? '' : 's'}</span>}
              </div>
            </div>
            {item.rationale && <p className="ai-rationale">{item.rationale}</p>}
            {item.sample_transactions.length > 0 && (
              <div className="ai-samples">
                {item.sample_transactions.map(tx => (
                  <div className="ai-sample-row" key={tx.id}>
                    <span>{tx.purchase_date} · {tx.merchant || tx.description}{tx.merchant && tx.merchant !== tx.description ? ` (${tx.description})` : ''} · {tx.account_name}</span>
                    <span className="ai-sample-amount">{money(tx.amount_minor)}</span>
                  </div>
                ))}
              </div>
            )}
            <div className="ai-controls">
              <label>Category
                <select value={draft.category_id} disabled={busy} onChange={e => updateDraft(item.id, 'category_id', e.target.value)}>
                  <option value="">Uncategorized</option>
                  {categories.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </label>
              <label>Spending type
                <select value={draft.spend_type} disabled={busy} onChange={e => updateDraft(item.id, 'spend_type', e.target.value)}>
                  <option value="regular">Regular</option>
                  <option value="exceptional">Exceptional</option>
                </select>
              </label>
            </div>
            <details className="ai-advanced">
              <summary>Edit rule name, regex pattern &amp; kind (<code>/{draft.pattern}/</code>)</summary>
              <div className="ai-advanced-grid">
                <label>Rule name
                  <input value={draft.name} maxLength={120} disabled={busy} onChange={e => updateDraft(item.id, 'name', e.target.value)}/>
                </label>
                <label>RE2 pattern
                  <input className="ai-pattern" value={draft.pattern} maxLength={512} disabled={busy} onChange={e => updateDraft(item.id, 'pattern', e.target.value)}/>
                </label>
                <label>Transaction kind
                  <select value={draft.kind} disabled={busy} onChange={e => updateDraft(item.id, 'kind', e.target.value)}>
                    <option value="">Leave unchanged</option>
                    <option value="expense">Expense</option>
                    <option value="refund">Refund</option>
                    <option value="income">Income</option>
                    <option value="transfer">Transfer</option>
                    <option value="interest">Interest</option>
                  </select>
                </label>
              </div>
            </details>
            <div className="ai-actions">
              <button className="primary" disabled={busy || !draft.name.trim() || !draft.pattern.trim()} onClick={() => void approve(item)}>{busyId === item.id ? 'Approving…' : 'Approve & apply'}</button>
              <button className="secondary" disabled={busy} onClick={() => void dismiss(item)}>Dismiss</button>
            </div>
          </article>;
        })}
      </div>
    )}
  </section>;
}
