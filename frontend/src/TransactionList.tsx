import React, { useState } from 'react';
import { filterTransactions } from './transaction-search';
import DeleteTransactionButton from './DeleteTransactionButton';

export type Tx = {
  id: string; account_id: string; account_name: string; amount_minor: number; currency: string;
  purchase_date: string; posted_date: string | null; date_provenance: string;
  description: string; merchant: string | null; kind: string; category_id: string | null;
  category: string; spend_type: string; event: string | null; source: string;
  recurring_id: string | null; can_delete: boolean;
  allocation: { start_month: string; end_month_exclusive: string } | null;
};
type Props = {
  rows: Tx[]; categories: Map<string, string>;
  onUpdate: (transaction: Tx, patch: object) => void | Promise<void>;
  onAllocate: (transaction: Tx) => void;
  onDelete: (transaction: Tx) => Promise<void>;
  hideNonExpenses?: boolean; setHideNonExpenses?: (value: boolean) => void;
  expensesOnly?: boolean; setExpensesOnly?: (value: boolean) => void;
  onlyUncategorized?: boolean; setOnlyUncategorized?: (value: boolean) => void;
  showFilters?: boolean; showYear?: boolean; emptyMessage?: string;
};
const money = (minor: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(minor / 100);

function TransactionRow({ tx, categories, onUpdate, onAllocate, onDelete, showYear }: {
  tx: Tx;
} & Pick<Props, 'categories' | 'onUpdate' | 'onAllocate' | 'onDelete' | 'showYear'>) {
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  async function update(patch: object) {
    if (busy) return;
    setBusy(true); setError('');
    try { await onUpdate(tx, patch); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  return <div className="tx-row" aria-label={`Transaction: ${tx.description}`}>
    <div className={`tx-amount ${tx.amount_minor > 0 ? 'positive' : ''}`}>{money(tx.amount_minor)}</div>
    <div className="tx-date"><time dateTime={tx.purchase_date}>{showYear ? tx.purchase_date : new Date(`${tx.purchase_date}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}</time>{tx.date_provenance === 'posted_fallback' && <small title="Purchase date unavailable; using posted date">posted fallback</small>}</div>
    <div className="tx-main">
      <strong>{tx.merchant || tx.description}</strong>
      {showYear && tx.merchant && tx.merchant !== tx.description && <small className="search-description">{tx.description}</small>}
      <span>{tx.account_name} · {tx.category}{tx.recurring_id ? ' · Monthly manual payment' : ''}{showYear ? ` · ${tx.source}` : ''}</span>
      <div className="tx-actions">
        <select aria-label="Category" disabled={busy} value={tx.category_id || ''} onChange={e => void update({ category_id: e.target.value || null })}><option value="">Uncategorized</option>{Array.from(categories.entries()).map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select>
        <button className={`type-pill ${tx.spend_type}`} disabled={busy} onClick={() => void update({ spend_type: tx.spend_type === 'regular' ? 'exceptional' : 'regular' })}>{tx.spend_type}</button>
        <select aria-label="Transaction kind" disabled={busy} value={tx.kind} onChange={e => void update({ kind: e.target.value })}><option value="expense">Expense</option><option value="refund">Refund</option><option value="income">Income</option><option value="transfer">Transfer</option><option value="interest">Interest</option></select>
        {(tx.kind === 'expense' || tx.kind === 'refund') && <button className="mini-action" disabled={busy} onClick={() => onAllocate(tx)}>{tx.allocation ? 'Edit spread' : 'Spread bill'}</button>}
        {tx.allocation && <span className="allocation-hint">{tx.allocation.start_month} → {tx.allocation.end_month_exclusive}</span>}
        <DeleteTransactionButton transaction={tx} onDelete={onDelete}/>
        {busy && <span role="status">Saving…</span>}
        {error && <span role="alert" className="error-text">{error}</span>}
      </div>
    </div>
  </div>;
}

export default function TransactionList({ rows, categories, onUpdate, onAllocate, onDelete,
  hideNonExpenses = false, setHideNonExpenses, expensesOnly = false, setExpensesOnly, onlyUncategorized = false, setOnlyUncategorized,
  showFilters = true, showYear = false, emptyMessage }: Props) {
  const [query, setQuery] = useState('');
  const searched = showFilters ? filterTransactions(rows, query) : rows;
  const visible = searched.filter(tx => (!hideNonExpenses || !['transfer', 'income', 'interest'].includes(tx.kind)) && (!expensesOnly || tx.kind === 'expense') && (!onlyUncategorized || !tx.category_id));
  return <>
    {showFilters && <div className="list-filters"><label className="transaction-search"><span className="sr-only">Search transactions</span><input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder="Search merchant, description, account, category…"/></label><label className="hide-toggle"><input type="checkbox" checked={hideNonExpenses} onChange={e => setHideNonExpenses?.(e.target.checked)}/>Hide transfers, income &amp; interest</label><label className="hide-toggle"><input type="checkbox" checked={expensesOnly} onChange={e => setExpensesOnly?.(e.target.checked)}/>Expenses only</label><label className="hide-toggle"><input type="checkbox" checked={onlyUncategorized} onChange={e => setOnlyUncategorized?.(e.target.checked)}/>Only uncategorized</label></div>}
    {!visible.length ? <div className="empty">{emptyMessage || (!rows.length ? 'No transactions this month. Add one manually or import a CSV.' : 'No transactions match your search and filters.')}</div> :
      <div className={`transaction-list${showYear ? ' all-months-list' : ''}`}>{visible.map(tx => <TransactionRow key={tx.id} tx={tx} categories={categories} onUpdate={onUpdate} onAllocate={onAllocate} onDelete={onDelete} showYear={showYear}/>)}</div>}
  </>;
}
