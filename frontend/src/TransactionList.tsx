import React, { useMemo, useState } from 'react';
import { filterTransactions } from './transaction-search';
import DeleteTransactionButton from './DeleteTransactionButton';
import { categoryColor } from './trends';

export type Tx = {
  id: string; account_id: string; account_name: string; amount_minor: number; currency: string;
  purchase_date: string; source_purchase_date?: string | null; posted_date: string | null; date_provenance: string;
  date_locked?: boolean;
  description: string; merchant: string | null; kind: string; category_id: string | null;
  category: string; spend_type: string; event: string | null; source: string;
  recurring_id: string | null; can_delete: boolean;
  allocation: { start_month: string; end_month_exclusive: string } | null;
};

export type TransactionListProps = {
  rows: Tx[];
  categories: Map<string, string>;
  categoryColors?: Map<string, string>;
  onUpdate: (transaction: Tx, patch: object) => void | Promise<void>;
  onAllocate: (transaction: Tx) => void;
  onDelete: (transaction: Tx) => Promise<void>;
  onSelect?: (transaction: Tx) => void;
  selectedId?: string | null;
  compactControls?: boolean;
  groupByDate?: boolean;
  hideNonExpenses?: boolean; setHideNonExpenses?: (value: boolean) => void;
  expensesOnly?: boolean; setExpensesOnly?: (value: boolean) => void;
  onlyUncategorized?: boolean; setOnlyUncategorized?: (value: boolean) => void;
  showFilters?: boolean; showYear?: boolean; emptyMessage?: string;
};

const KIND_LABELS: Record<string, string> = {
  expense: 'Expense',
  refund: 'Refund',
  income: 'Income',
  transfer: 'Transfer',
  interest: 'Interest',
};

const money = (minor: number) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(minor / 100);

const formatShortDate = (dateStr: string) =>
  new Date(`${dateStr}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

const formatDateGroupHeader = (dateStr: string, showYear: boolean) =>
  new Date(`${dateStr}T12:00:00`).toLocaleDateString(
    'en-US',
    showYear
      ? { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }
      : { weekday: 'short', month: 'short', day: 'numeric' },
  );

type RowProps = {
  tx: Tx;
  categoryEntries: [string, string][];
  resolvedColors: Map<string, string>;
  onUpdate: (transaction: Tx, patch: object) => void | Promise<void>;
  onAllocate: (transaction: Tx) => void;
  onDelete: (transaction: Tx) => Promise<void>;
  onSelect?: (transaction: Tx) => void;
  isSelected: boolean;
  isCompact: boolean;
  groupByDate: boolean;
  showYear: boolean;
};

function TransactionRow({
  tx,
  categoryEntries,
  resolvedColors,
  onUpdate,
  onAllocate,
  onDelete,
  onSelect,
  isSelected,
  isCompact,
  groupByDate,
  showYear,
}: RowProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function update(patch: object) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await onUpdate(tx, patch);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (isCompact) {
    const dotColor = tx.category_id
      ? (resolvedColors.get(tx.category_id) ?? categoryColor(0))
      : '#d97706';
    const isSpendKind = tx.kind === 'expense' || tx.kind === 'refund';

    return (
      <div
        className={`tx-row is-interactive${isSelected ? ' is-selected' : ''}`}
        onClick={() => onSelect?.(tx)}
        aria-label={`Transaction: ${tx.description}`}
      >
        <div
          className="tx-main"
          role={onSelect ? 'button' : undefined}
          tabIndex={onSelect ? 0 : undefined}
          aria-pressed={onSelect ? isSelected : undefined}
          onKeyDown={e => {
            if (onSelect && (e.key === 'Enter' || e.key === ' ')) {
              e.preventDefault();
              onSelect(tx);
            }
          }}
        >
          <strong className="tx-title">{tx.merchant || tx.description}</strong>
          {showYear && tx.merchant && tx.merchant !== tx.description && (
            <small className="search-description">{tx.description}</small>
          )}
          <div className="tx-meta">
            <span>{tx.account_name}</span>
            {(!groupByDate || showYear) && (
              <time dateTime={tx.purchase_date}>
                {showYear ? tx.purchase_date : formatShortDate(tx.purchase_date)}
              </time>
            )}
            {tx.date_provenance === 'posted_fallback' && (
              <span className="tx-tag tx-tag-warn" title="Purchase date unavailable; using posted date">
                posted fallback
              </span>
            )}
            {tx.date_provenance === 'user' && (
              <span
                className="tx-tag"
                title={
                  tx.source_purchase_date && tx.source_purchase_date !== tx.purchase_date
                    ? `Adjusted from original bank date ${tx.source_purchase_date}`
                    : 'Effective date adjusted manually'
                }
              >
                date adjusted
              </span>
            )}
            {tx.recurring_id && <span className="tx-tag">Monthly manual</span>}
            {tx.allocation && (
              <span className="tx-tag tx-tag-spread">
                Spread · {tx.allocation.start_month} → {tx.allocation.end_month_exclusive}
              </span>
            )}
            {tx.kind !== 'expense' && (
              <span className={`tx-tag tx-tag-kind kind-${tx.kind}`}>{tx.kind}</span>
            )}
            {busy && (
              <span className="tx-tag" role="status">
                Saving…
              </span>
            )}
            {error && (
              <span role="alert" className="error-text">
                {error}
              </span>
            )}
          </div>
        </div>

        <div
          className="tx-pills"
          onClick={e => e.stopPropagation()}
          onKeyDown={e => e.stopPropagation()}
        >
          {isSpendKind ? (
            <>
              <span className={`cat-pill${!tx.category_id ? ' is-uncategorized' : ''}`}>
                <span className="cat-dot" style={{ background: dotColor }} aria-hidden="true" />
                <select
                  aria-label="Category"
                  disabled={busy}
                  value={tx.category_id || ''}
                  onChange={e => void update({ category_id: e.target.value || null })}
                >
                  <option value="">Uncategorized</option>
                  {categoryEntries.map(([id, name]) => (
                    <option key={id} value={id}>
                      {name}
                    </option>
                  ))}
                </select>
              </span>
              <button
                type="button"
                className={`type-pill ${tx.spend_type}`}
                disabled={busy}
                onClick={() =>
                  void update({ spend_type: tx.spend_type === 'regular' ? 'exceptional' : 'regular' })
                }
              >
                {tx.spend_type}
              </button>
            </>
          ) : (
            <span className={`kind-pill kind-${tx.kind}`}>{KIND_LABELS[tx.kind] || tx.kind}</span>
          )}
        </div>

        <div className={`tx-amount tabular-nums${tx.amount_minor > 0 ? ' positive' : ''}`}>
          {money(tx.amount_minor)}
        </div>
      </div>
    );
  }

  return (
    <div className="tx-row" aria-label={`Transaction: ${tx.description}`}>
      <div className={`tx-amount ${tx.amount_minor > 0 ? 'positive' : ''}`}>
        {money(tx.amount_minor)}
      </div>
      <div className="tx-date">
        <time dateTime={tx.purchase_date}>
          {showYear ? tx.purchase_date : formatShortDate(tx.purchase_date)}
        </time>
        {tx.date_provenance === 'posted_fallback' && (
          <small title="Purchase date unavailable; using posted date">posted fallback</small>
        )}
      </div>
      <div className="tx-main">
        <strong>{tx.merchant || tx.description}</strong>
        {showYear && tx.merchant && tx.merchant !== tx.description && (
          <small className="search-description">{tx.description}</small>
        )}
        <span>
          {tx.account_name} · {tx.category}
          {tx.recurring_id ? ' · Monthly manual payment' : ''}
          {showYear ? ` · ${tx.source}` : ''}
        </span>
        <div className="tx-actions">
          <select
            aria-label="Category"
            disabled={busy}
            value={tx.category_id || ''}
            onChange={e => void update({ category_id: e.target.value || null })}
          >
            <option value="">Uncategorized</option>
            {categoryEntries.map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
          <button
            className={`type-pill ${tx.spend_type}`}
            disabled={busy}
            onClick={() =>
              void update({ spend_type: tx.spend_type === 'regular' ? 'exceptional' : 'regular' })
            }
          >
            {tx.spend_type}
          </button>
          <select
            aria-label="Transaction kind"
            disabled={busy}
            value={tx.kind}
            onChange={e => void update({ kind: e.target.value })}
          >
            <option value="expense">Expense</option>
            <option value="refund">Refund</option>
            <option value="income">Income</option>
            <option value="transfer">Transfer</option>
            <option value="interest">Interest</option>
          </select>
          {(tx.kind === 'expense' || tx.kind === 'refund') && (
            <button className="mini-action" disabled={busy} onClick={() => onAllocate(tx)}>
              {tx.allocation ? 'Edit spread' : 'Spread bill'}
            </button>
          )}
          {tx.allocation && (
            <span className="allocation-hint">
              {tx.allocation.start_month} → {tx.allocation.end_month_exclusive}
            </span>
          )}
          <DeleteTransactionButton transaction={tx} onDelete={onDelete} />
          {busy && <span role="status">Saving…</span>}
          {error && (
            <span role="alert" className="error-text">
              {error}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

export default function TransactionList({
  rows,
  categories,
  categoryColors,
  onUpdate,
  onAllocate,
  onDelete,
  onSelect,
  selectedId = null,
  compactControls,
  groupByDate = false,
  hideNonExpenses = false,
  setHideNonExpenses,
  expensesOnly = false,
  setExpensesOnly,
  onlyUncategorized = false,
  setOnlyUncategorized,
  showFilters = true,
  showYear = false,
  emptyMessage,
}: TransactionListProps) {
  const [query, setQuery] = useState('');
  const isCompact = compactControls ?? Boolean(onSelect);

  const categoryEntries = useMemo(() => Array.from(categories.entries()), [categories]);
  const resolvedColors = useMemo(() => {
    const map = new Map<string, string>();
    categoryEntries.forEach(([id], index) => {
      map.set(id, categoryColors?.get(id) ?? categoryColor(index));
    });
    return map;
  }, [categoryEntries, categoryColors]);

  const searched = showFilters ? filterTransactions(rows, query) : rows;
  const visible = searched.filter(
    tx =>
      (!hideNonExpenses || !['transfer', 'income', 'interest'].includes(tx.kind)) &&
      (!expensesOnly || tx.kind === 'expense') &&
      (!onlyUncategorized || !tx.category_id),
  );

  const grouped = useMemo(() => {
    if (!groupByDate) return null;
    const groups: { date: string; items: Tx[] }[] = [];
    for (const tx of visible) {
      const last = groups[groups.length - 1];
      if (last && last.date === tx.purchase_date) {
        last.items.push(tx);
      } else {
        groups.push({ date: tx.purchase_date, items: [tx] });
      }
    }
    return groups;
  }, [groupByDate, visible]);

  const renderRow = (tx: Tx) => (
    <TransactionRow
      key={tx.id}
      tx={tx}
      categoryEntries={categoryEntries}
      resolvedColors={resolvedColors}
      onUpdate={onUpdate}
      onAllocate={onAllocate}
      onDelete={onDelete}
      onSelect={onSelect}
      isSelected={selectedId === tx.id}
      isCompact={isCompact}
      groupByDate={groupByDate}
      showYear={showYear}
    />
  );

  return (
    <>
      {showFilters && (
        <div className="list-filters">
          <label className="transaction-search">
            <span className="sr-only">Search transactions</span>
            <input
              type="search"
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="Search merchant, description, account, category…"
            />
          </label>
          <label className="hide-toggle">
            <input
              type="checkbox"
              checked={hideNonExpenses}
              onChange={e => setHideNonExpenses?.(e.target.checked)}
            />
            Hide transfers, income &amp; interest
          </label>
          <label className="hide-toggle">
            <input
              type="checkbox"
              checked={expensesOnly}
              onChange={e => setExpensesOnly?.(e.target.checked)}
            />
            Expenses only
          </label>
          <label className="hide-toggle">
            <input
              type="checkbox"
              checked={onlyUncategorized}
              onChange={e => setOnlyUncategorized?.(e.target.checked)}
            />
            Only uncategorized
          </label>
        </div>
      )}
      {!visible.length ? (
        <div className="empty">
          {emptyMessage ||
            (!rows.length
              ? 'No transactions this month. Add one manually or import a CSV.'
              : 'No transactions match your search and filters.')}
        </div>
      ) : (
        <div
          className={`transaction-list${showYear ? ' all-months-list' : ''}${
            isCompact ? ' is-compact' : ''
          }`}
        >
          {grouped
            ? grouped.map((group, idx) => (
                <div className="date-group" key={`${group.date}-${idx}`}>
                  <div className="date-group-header">
                    <time dateTime={group.date}>
                      {formatDateGroupHeader(group.date, showYear)}
                    </time>
                  </div>
                  {group.items.map(renderRow)}
                </div>
              ))
            : visible.map(renderRow)}
        </div>
      )}
    </>
  );
}
