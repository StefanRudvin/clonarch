import React, { useEffect, useRef, useState } from 'react';
import { formatMoney as money, monthLabel, type TrendFilters } from './trends';

type Selection = { month: string; categoryId: string; category: string; basis: 'actual' | 'normalized'; filters: TrendFilters; color?: string; shareLabel?: string };
type Item = { id: string; description: string; merchant: string | null; account_name: string; purchase_date: string; amount_minor: number; contribution_minor: number; kind: string; spend_type: string };
type Page = { items: Item[]; total: number; total_contribution_minor: number };
export default function TrendItemsDialog({ selection, load, onClose }: { selection: Selection; load: (path: string, options?: RequestInit) => Promise<any>; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [offset, setOffset] = useState(0), [attempt, setAttempt] = useState(0);
  const [page, setPage] = useState<Page | null>(null), [error, setError] = useState('');
  useEffect(() => {
    const element = dialog.current!;
    if (element.showModal) { if (!element.open) element.showModal(); } else element.setAttribute('open', '');
    return () => { if (element.close && element.open) element.close(); };
  }, []);
  useEffect(() => { setOffset(0); }, [selection]);
  useEffect(() => {
    const controller = new AbortController();
    setPage(null); setError('');
    const query = new URLSearchParams({ month: selection.month, category_id: selection.categoryId, basis: selection.basis,
      regular: String(selection.filters.regular), exceptional: String(selection.filters.exceptional), refunds: String(selection.filters.refunds), offset: String(offset), limit: '100' });
    load(`/reports/trends/items?${query}`, { signal: controller.signal })
      .then(result => {
        if (controller.signal.aborted) return;
        const data = result.data as Page;
        if (offset > 0 && data.total > 0 && offset >= data.total) {
          setOffset(Math.floor((data.total - 1) / 100) * 100);
        } else setPage(data);
      })
      .catch(err => { if (!controller.signal.aborted) setError(err.message); });
    return () => controller.abort();
  }, [selection, offset, attempt, load]);
  return <dialog ref={dialog} className="trend-items-dialog" aria-labelledby="trend-items-heading" onCancel={event => { event.preventDefault(); onClose(); }} onClick={event => { if (event.target === dialog.current) onClose(); }}>
    <div className="trend-panel-head"><div><h3 id="trend-items-heading" className="trend-items-title">{selection.color && <span className="pie-dot" style={{ background: selection.color }} aria-hidden="true"/>}{selection.category} · {monthLabel(selection.month)}{selection.shareLabel && <span className="trend-share-pill">{selection.shareLabel}</span>}</h3><p>{selection.basis === 'normalized' ? 'Smoothed monthly contributions; original purchases shown separately.' : 'Actual spending for this month.'} Matches the chart’s Regular, Exceptional and Refunds filters.</p></div><button autoFocus className="secondary" onClick={onClose} aria-label="Close transaction details">Close</button></div>
    {error ? <p role="alert">Could not load items: {error} <button onClick={() => setAttempt(value => value + 1)}>Retry</button></p> : !page ? <p role="status">Loading transactions…</p> : <>
      <p><strong>{page.total} items · {money(page.total_contribution_minor)} net spending</strong></p>
      {page.items.length ? <div className="trend-table-scroll"><table><caption>Transactions contributing to {selection.category} in {monthLabel(selection.month)}</caption><thead><tr><th>Date</th><th>Description / account</th><th>Type</th><th>Original amount</th><th>Spending contribution</th></tr></thead><tbody>{page.items.map(item => <tr key={item.id}><td>{item.purchase_date}</td><td>{item.merchant || item.description}<small>{item.account_name}</small></td><td>{item.spend_type} · {item.kind}</td><td>{money(item.amount_minor)}</td><td>{money(item.contribution_minor)}</td></tr>)}</tbody></table></div> : <p>No matching transactions. The ledger may have changed; refresh Trends to update the chart.</p>}
      <div className="trend-item-pages"><button className="secondary" disabled={offset === 0} onClick={() => setOffset(value => Math.max(0, value - 100))}>Previous</button><span>{page.total && page.items.length ? `${offset + 1}–${Math.min(offset + page.items.length, page.total)} of ${page.total}` : '0 items'}</span><button className="secondary" disabled={offset + 100 >= page.total} onClick={() => setOffset(value => value + 100)}>Next</button></div>
      <p className="tiny">Positive contributions are spending; negative contributions are refunds. Original amounts use ledger signs. Read-only list.</p>
    </>}
  </dialog>;
}
