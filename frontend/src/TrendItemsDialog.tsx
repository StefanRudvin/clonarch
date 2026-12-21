import React, { useEffect, useRef, useState } from 'react';
import { formatMoney as money, monthLabel, type TrendFilters } from './trends';

type Selection = {
  month: string;
  categoryId: string;
  category: string;
  basis: 'actual' | 'normalized';
  filters: TrendFilters;
  color?: string;
  shareLabel?: string;
};

type Item = {
  id: string;
  description: string;
  merchant: string | null;
  account_name: string;
  purchase_date: string;
  amount_minor: number;
  contribution_minor: number;
  kind: string;
  spend_type: string;
};

type Page = {
  items: Item[];
  total: number;
  total_contribution_minor: number;
};

type Category = { id: string; name: string };

export default function TrendItemsDialog({
  selection,
  load,
  onClose,
  categories,
  onUpdateItem,
}: {
  selection: Selection;
  load: (path: string, options?: RequestInit) => Promise<any>;
  onClose: () => void;
  categories?: Category[];
  onUpdateItem?: (
    itemId: string,
    patch: { category_id?: string | null; spend_type?: 'regular' | 'exceptional' },
  ) => Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [offset, setOffset] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const [page, setPage] = useState<Page | null>(null);
  const [error, setError] = useState('');
  const [busyIds, setBusyIds] = useState<Record<string, boolean>>({});
  const [rowCategory, setRowCategory] = useState<Record<string, string>>({});
  const [rowSpendType, setRowSpendType] = useState<Record<string, 'regular' | 'exceptional'>>({});
  const [editError, setEditError] = useState('');

  const editable = Boolean(categories && onUpdateItem);
  const defaultCategoryId = selection.categoryId === 'uncategorized' ? '' : selection.categoryId;
  const fetchKey = `${selection.month}|${selection.categoryId}|${selection.basis}|${selection.filters.regular}|${selection.filters.exceptional}|${selection.filters.refunds}|${offset}`;
  const prevFetchKey = useRef(fetchKey);

  useEffect(() => {
    const element = dialog.current!;
    if (element.showModal) {
      if (!element.open) element.showModal();
    } else {
      element.setAttribute('open', '');
    }
    return () => {
      if (element.close && element.open) element.close();
    };
  }, []);

  useEffect(() => {
    setOffset(0);
    setBusyIds({});
    setRowCategory({});
    setRowSpendType({});
    setEditError('');
  }, [selection]);

  useEffect(() => {
    const controller = new AbortController();
    const keyChanged = prevFetchKey.current !== fetchKey;
    prevFetchKey.current = fetchKey;
    if (keyChanged) setPage(null);
    setError('');
    const query = new URLSearchParams({
      month: selection.month,
      category_id: selection.categoryId,
      basis: selection.basis,
      regular: String(selection.filters.regular),
      exceptional: String(selection.filters.exceptional),
      refunds: String(selection.filters.refunds),
      offset: String(offset),
      limit: '100',
    });
    load(`/reports/trends/items?${query}`, { signal: controller.signal })
      .then(result => {
        if (controller.signal.aborted) return;
        const data = result.data as Page;
        if (offset > 0 && data.total > 0 && offset >= data.total) {
          setOffset(Math.floor((data.total - 1) / 100) * 100);
        } else {
          setPage(data);
          setRowCategory({});
          setRowSpendType({});
        }
      })
      .catch(err => {
        if (!controller.signal.aborted) setError(err.message);
      });
    return () => controller.abort();
  }, [selection, offset, attempt, load, fetchKey]);

  async function handleCategoryChange(item: Item, nextValue: string) {
    if (!onUpdateItem) return;
    setEditError('');
    setRowCategory(prev => ({ ...prev, [item.id]: nextValue }));
    setBusyIds(prev => ({ ...prev, [item.id]: true }));
    try {
      await onUpdateItem(item.id, { category_id: nextValue || null });
      setAttempt(v => v + 1);
    } catch (err: any) {
      setRowCategory(prev => {
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
      setEditError(err?.message || 'Could not update transaction category.');
    } finally {
      setBusyIds(prev => ({ ...prev, [item.id]: false }));
    }
  }

  async function handleSpendTypeToggle(item: Item, nextSpendType: 'regular' | 'exceptional') {
    if (!onUpdateItem) return;
    setEditError('');
    setRowSpendType(prev => ({ ...prev, [item.id]: nextSpendType }));
    setBusyIds(prev => ({ ...prev, [item.id]: true }));
    try {
      await onUpdateItem(item.id, { spend_type: nextSpendType });
      setAttempt(v => v + 1);
    } catch (err: any) {
      setRowSpendType(prev => {
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
      setEditError(err?.message || 'Could not update spend type.');
    } finally {
      setBusyIds(prev => ({ ...prev, [item.id]: false }));
    }
  }

  const hasSelectedCategoryOption =
    !defaultCategoryId || Boolean(categories?.some(cat => cat.id === defaultCategoryId));

  return (
    <dialog
      ref={dialog}
      className="trend-items-dialog"
      aria-labelledby="trend-items-heading"
      onCancel={event => {
        event.preventDefault();
        onClose();
      }}
      onClick={event => {
        if (event.target === dialog.current) onClose();
      }}
    >
      <div className="trend-panel-head">
        <div>
          <h3 id="trend-items-heading" className="trend-items-title">
            {selection.color && (
              <span className="pie-dot" style={{ background: selection.color }} aria-hidden="true" />
            )}
            {selection.category} · {monthLabel(selection.month)}
            {selection.shareLabel && <span className="trend-share-pill">{selection.shareLabel}</span>}
          </h3>
          <p>
            {selection.basis === 'normalized'
              ? 'Smoothed monthly contributions; original purchases shown separately.'
              : 'Actual spending for this month.'}{' '}
            Matches the chart’s Regular, Exceptional and Refunds filters.
          </p>
        </div>
        <button autoFocus className="secondary" onClick={onClose} aria-label="Close transaction details">
          Close
        </button>
      </div>

      {editError && (
        <p role="alert" className="trend-edit-error">
          {editError}
        </p>
      )}

      {error ? (
        <p role="alert">
          Could not load items: {error}{' '}
          <button onClick={() => setAttempt(value => value + 1)}>Retry</button>
        </p>
      ) : !page ? (
        <p role="status">Loading transactions…</p>
      ) : (
        <>
          <p className="trend-items-summary">
            <strong>
              {page.total} items · {money(page.total_contribution_minor)} net spending
            </strong>
          </p>
          {page.items.length ? (
            <div className="trend-table-scroll">
              <table className={editable ? 'trend-items-table is-editable' : 'trend-items-table'}>
                <caption>
                  Transactions contributing to {selection.category} in {monthLabel(selection.month)}
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Date</th>
                    <th scope="col">Description / account</th>
                    {editable && <th scope="col">Category</th>}
                    <th scope="col">Type</th>
                    <th scope="col">Original amount</th>
                    <th scope="col">Spending contribution</th>
                  </tr>
                </thead>
                <tbody>
                  {page.items.map(item => {
                    const itemLabel = item.merchant || item.description;
                    const isBusy = Boolean(busyIds[item.id]);
                    const currentCategory = rowCategory[item.id] ?? defaultCategoryId;
                    const currentSpendType = (rowSpendType[item.id] ?? item.spend_type) as
                      | 'regular'
                      | 'exceptional';
                    const nextSpendType = currentSpendType === 'regular' ? 'exceptional' : 'regular';

                    return (
                      <tr key={item.id} className={isBusy ? 'is-saving' : undefined}>
                        <td>{item.purchase_date}</td>
                        <td className="trend-item-desc">
                          {itemLabel}
                          <small>{item.account_name}</small>
                        </td>
                        {editable && categories && (
                          <td className="trend-item-cat-cell">
                            <select
                              className="trend-edit-select"
                              aria-label={`Category for ${itemLabel}`}
                              value={currentCategory}
                              disabled={isBusy}
                              onChange={event => handleCategoryChange(item, event.target.value)}
                            >
                              <option value="">Uncategorized</option>
                              {!hasSelectedCategoryOption && (
                                <option value={defaultCategoryId}>{selection.category}</option>
                              )}
                              {categories.map(cat => (
                                <option key={cat.id} value={cat.id}>
                                  {cat.name}
                                </option>
                              ))}
                            </select>
                          </td>
                        )}
                        <td className="trend-item-type-cell">
                          {editable ? (
                            <span className="trend-edit-type-wrap">
                              <button
                                type="button"
                                className={`type-pill ${currentSpendType}`}
                                disabled={isBusy}
                                title={`Switch to ${nextSpendType}`}
                                aria-label={`${currentSpendType} spend type for ${itemLabel}`}
                                onClick={() => handleSpendTypeToggle(item, nextSpendType)}
                              >
                                {currentSpendType}
                              </button>
                              <span className="trend-item-kind">{item.kind}</span>
                            </span>
                          ) : (
                            `${item.spend_type} · ${item.kind}`
                          )}
                        </td>
                        <td>{money(item.amount_minor)}</td>
                        <td>{money(item.contribution_minor)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <p>No matching transactions. The ledger may have changed; refresh Trends to update the chart.</p>
          )}
          <div className="trend-item-pages">
            <button
              className="secondary"
              disabled={offset === 0}
              onClick={() => setOffset(value => Math.max(0, value - 100))}
            >
              Previous
            </button>
            <span>
              {page.total && page.items.length
                ? `${offset + 1}–${Math.min(offset + page.items.length, page.total)} of ${page.total}`
                : '0 items'}
            </span>
            <button
              className="secondary"
              disabled={offset + 100 >= page.total}
              onClick={() => setOffset(value => value + 100)}
            >
              Next
            </button>
          </div>
          <p className="tiny">
            {editable
              ? 'Positive contributions are spending; negative contributions are refunds. Edits here update the ledger and charts immediately.'
              : 'Positive contributions are spending; negative contributions are refunds. Original amounts use ledger signs. Read-only list.'}
          </p>
        </>
      )}
    </dialog>
  );
}
