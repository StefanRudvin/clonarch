import React, { useState } from 'react';

type DeletableTransaction = { id: string; description: string; can_delete: boolean; recurring_id: string | null };

export default function DeleteTransactionButton<T extends DeletableTransaction>({ transaction, onDelete }: {
  transaction: T; onDelete: (transaction: T) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  if (!transaction.can_delete) return null;
  async function remove() {
    if (busy) return;
    const recurrence = transaction.recurring_id
      ? ' Only this payment will be deleted. The monthly schedule and future payments will not change; use Stop payment to stop recurring payments.' : '';
    if (!window.confirm(`Delete “${transaction.description}”? It will be removed from the transaction list and all spending/income totals.${recurrence}`)) return;
    setBusy(true); setError('');
    try { await onDelete(transaction); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  return <>
    <button type="button" className="mini-action delete-rule" disabled={busy} onClick={remove} aria-label={`Delete transaction: ${transaction.description}`}>{busy ? 'Deleting…' : 'Delete'}</button>
    {error && <span className="error-text" role="alert">{error}</span>}
  </>;
}
