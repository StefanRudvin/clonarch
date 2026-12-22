import React, { useEffect, useMemo, useState } from 'react';
import DeleteTransactionButton from './DeleteTransactionButton';
import type { Tx } from './TransactionList';

export type TransactionInspectorProps = {
  transaction: Tx | null;
  categories: { id: string; name: string }[];
  onClose: () => void;
  onUpdate: (tx: Tx, patch: object) => Promise<any>;
  onDelete: (tx: Tx) => Promise<void>;
  onSaveAllocation: (tx: Tx, startMonth: string, months: number) => Promise<void>;
  onRemoveAllocation: (tx: Tx) => Promise<void>;
  onCreateRuleFromTx: (tx: Tx) => Promise<void>;
};

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const BASE_SPREAD_OPTIONS = [3, 6, 9, 12, 18, 24, 36, 48, 60];
const PRESET_SPREAD_MONTHS = [3, 6, 12, 24];

const money = (minor: number) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(minor / 100);

function monthDiff(start: string, end: string): number {
  const [sy, sm] = start.split('-').map(Number);
  const [ey, em] = end.split('-').map(Number);
  return ey * 12 + em - (sy * 12 + sm);
}

function sourceLabel(tx: Tx): string {
  if (tx.recurring_id) return 'Monthly manual payment';
  switch (tx.source) {
    case 'plaid':
      return 'Plaid';
    case 'csv':
    case 'csv_import':
      return 'CSV import';
    case 'manual':
      return 'Manual entry';
    default:
      return tx.source;
  }
}

export default function TransactionInspector({
  transaction,
  categories,
  onClose,
  onUpdate,
  onDelete,
  onSaveAllocation,
  onRemoveAllocation,
  onCreateRuleFromTx,
}: TransactionInspectorProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [draftDate, setDraftDate] = useState('');
  const [startMonth, setStartMonth] = useState('');
  const [spreadMonths, setSpreadMonths] = useState(12);

  useEffect(() => {
    if (!transaction) return;
    setError('');
    setDraftDate(transaction.purchase_date);
    if (transaction.allocation) {
      setStartMonth(transaction.allocation.start_month);
      const span = monthDiff(
        transaction.allocation.start_month,
        transaction.allocation.end_month_exclusive,
      );
      setSpreadMonths(span >= 1 && span <= 60 ? span : 12);
    } else {
      setStartMonth(transaction.purchase_date.slice(0, 7));
      setSpreadMonths(12);
    }
  }, [
    transaction?.id,
    transaction?.purchase_date,
    transaction?.allocation?.start_month,
    transaction?.allocation?.end_month_exclusive,
  ]);

  useEffect(() => {
    if (!transaction) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [transaction, onClose]);

  const spreadOptions = useMemo(() => {
    if (spreadMonths >= 1 && spreadMonths <= 60 && !BASE_SPREAD_OPTIONS.includes(spreadMonths)) {
      return [...BASE_SPREAD_OPTIONS, spreadMonths].sort((a, b) => a - b);
    }
    return BASE_SPREAD_OPTIONS;
  }, [spreadMonths]);

  if (!transaction) return null;

  const currentTx = transaction;
  const displayTitle = currentTx.merchant || currentTx.description;
  const isSpreadEligible = currentTx.kind === 'expense' || currentTx.kind === 'refund';
  const currentSpan = currentTx.allocation
    ? monthDiff(currentTx.allocation.start_month, currentTx.allocation.end_month_exclusive)
    : null;

  async function runAction(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (e) {
      setError((e as Error).message || 'Unable to save changes');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="inspector-backdrop"
      onMouseDown={e => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside
        className="inspector-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={`Transaction details: ${displayTitle}`}
      >
        <div className="inspector-header">
          <div>
            <div className="eyebrow">
              {currentTx.account_name} · {currentTx.purchase_date}
            </div>
            <h2>{displayTitle}</h2>
          </div>
          <button
            type="button"
            className="inspector-close"
            aria-label="Close transaction details"
            onClick={onClose}
          >
            ×
          </button>
        </div>

        <div className="inspector-body">
          <div className="inspector-summary">
            <div
              className={`inspector-amount tabular-nums${
                currentTx.amount_minor > 0 ? ' positive' : ''
              }`}
            >
              {money(currentTx.amount_minor)}
            </div>
            {currentTx.date_locked || currentTx.date_provenance === 'user' ? (
              <p className="tiny inspector-date-note">
                {currentTx.source_purchase_date &&
                currentTx.source_purchase_date !== currentTx.purchase_date
                  ? `Adjusted from bank date ${currentTx.source_purchase_date}`
                  : 'Effective date adjusted'}
                {currentTx.posted_date ? ` · Posted ${currentTx.posted_date}` : ''}
              </p>
            ) : currentTx.date_provenance === 'posted_fallback' ? (
              <p className="tiny inspector-date-note">
                Purchase date unavailable; using posted date (
                {currentTx.posted_date || currentTx.purchase_date}).
              </p>
            ) : (
              currentTx.posted_date &&
              currentTx.posted_date !== currentTx.purchase_date && (
                <p className="tiny inspector-date-note">
                  Purchased {currentTx.purchase_date} · Posted {currentTx.posted_date}
                </p>
              )
            )}
          </div>

          {error && (
            <div className="error-text inspector-error" role="alert">
              {error}
            </div>
          )}

          <div className="inspector-fields">
            <label className="inspector-field">
              <span>Category</span>
              <select
                aria-label="Inspector category"
                disabled={busy}
                value={currentTx.category_id || ''}
                onChange={e =>
                  void runAction(() =>
                    onUpdate(currentTx, { category_id: e.target.value || null }),
                  )
                }
              >
                <option value="">Uncategorized</option>
                {categories.map(category => (
                  <option key={category.id} value={category.id}>
                    {category.name}
                  </option>
                ))}
              </select>
            </label>

            <div className="inspector-field">
              <span className="inspector-label">Spending type</span>
              <div className="segmented inspector-segmented" role="group" aria-label="Spending type">
                <button
                  type="button"
                  className={currentTx.spend_type === 'regular' ? 'selected' : ''}
                  aria-pressed={currentTx.spend_type === 'regular'}
                  disabled={busy}
                  onClick={() => {
                    if (currentTx.spend_type !== 'regular') {
                      void runAction(() => onUpdate(currentTx, { spend_type: 'regular' }));
                    }
                  }}
                >
                  Regular
                </button>
                <button
                  type="button"
                  className={currentTx.spend_type === 'exceptional' ? 'selected' : ''}
                  aria-pressed={currentTx.spend_type === 'exceptional'}
                  disabled={busy}
                  onClick={() => {
                    if (currentTx.spend_type !== 'exceptional') {
                      void runAction(() => onUpdate(currentTx, { spend_type: 'exceptional' }));
                    }
                  }}
                >
                  Exceptional
                </button>
              </div>
            </div>

            <label className="inspector-field">
              <span>Transaction kind</span>
              <select
                aria-label="Inspector transaction kind"
                disabled={busy}
                value={currentTx.kind}
                onChange={e =>
                  void runAction(() => onUpdate(currentTx, { kind: e.target.value }))
                }
              >
                <option value="expense">Expense</option>
                <option value="refund">Refund</option>
                <option value="income">Income</option>
                <option value="transfer">Transfer</option>
                <option value="interest">Interest</option>
              </select>
            </label>

            <div className="inspector-field">
              <label htmlFor="inspector-effective-date">Effective date</label>
              <input
                id="inspector-effective-date"
                type="date"
                aria-label="Inspector effective date"
                disabled={busy}
                value={draftDate}
                onChange={e => setDraftDate(e.target.value)}
              />
              {(draftDate !== currentTx.purchase_date || Boolean(currentTx.date_locked)) && (
                <div className="inspector-card-actions">
                  {draftDate !== currentTx.purchase_date && (
                    <button
                      type="button"
                      className="primary"
                      disabled={busy || !DATE_RE.test(draftDate)}
                      onClick={() =>
                        void runAction(async () => {
                          await onUpdate(currentTx, { purchase_date: draftDate });
                        })
                      }
                    >
                      Save date
                    </button>
                  )}
                  {currentTx.date_locked && (
                    <button
                      type="button"
                      className="secondary"
                      disabled={busy}
                      onClick={() =>
                        void runAction(async () => {
                          await onUpdate(currentTx, { reset_purchase_date: true });
                        })
                      }
                    >
                      Reset to bank date
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>

          {isSpreadEligible && (
            <section className="inspector-card" aria-label="Spread annual bill">
              <div className="inspector-card-head">
                <strong>Spread annual bill</strong>
                <span className="inspector-spread-status">
                  {currentTx.allocation
                    ? `${currentTx.allocation.start_month} → ${currentTx.allocation.end_month_exclusive} (${currentSpan} mo)`
                    : 'Off'}
                </span>
              </div>
              <p className="tiny">
                Smooth a large or annual bill across multiple months in the smoothed view without
                changing actual charges.
              </p>
              <label className="inspector-field">
                <span>First month</span>
                <input
                  type="month"
                  aria-label="Spread first month"
                  disabled={busy}
                  value={startMonth}
                  onChange={e => setStartMonth(e.target.value)}
                />
              </label>
              <div className="inspector-field">
                <span className="inspector-label">Spread duration</span>
                <div className="preset-pills" role="group" aria-label="Spread duration presets">
                  {PRESET_SPREAD_MONTHS.map(months => (
                    <button
                      key={months}
                      type="button"
                      className={`preset-pill${spreadMonths === months ? ' selected' : ''}`}
                      aria-pressed={spreadMonths === months}
                      disabled={busy}
                      onClick={() => setSpreadMonths(months)}
                    >
                      {months} mo
                    </button>
                  ))}
                </div>
                <select
                  aria-label="Spread months"
                  disabled={busy}
                  value={String(spreadMonths)}
                  onChange={e => setSpreadMonths(Number(e.target.value))}
                >
                  {spreadOptions.map(months => (
                    <option key={months} value={months}>
                      {months} months
                    </option>
                  ))}
                </select>
              </div>
              <div className="inspector-card-actions">
                <button
                  type="button"
                  className="primary"
                  disabled={busy || !MONTH_RE.test(startMonth)}
                  onClick={() =>
                    void runAction(() => onSaveAllocation(currentTx, startMonth, spreadMonths))
                  }
                >
                  Save spread
                </button>
                {currentTx.allocation && (
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy}
                    onClick={() => void runAction(() => onRemoveAllocation(currentTx))}
                  >
                    Remove spread
                  </button>
                )}
              </div>
            </section>
          )}

          <section className="inspector-section">
            <div className="inspector-section-head">
              <span className="inspector-label">Original bank description</span>
              <span className="source-badge">{sourceLabel(currentTx)}</span>
            </div>
            <div className="raw-description">{currentTx.description}</div>
          </section>

          <div className="inspector-rule-action">
            <button
              type="button"
              className="secondary wide"
              disabled={busy}
              onClick={() => void runAction(() => onCreateRuleFromTx(currentTx))}
            >
              Create rule from this merchant
            </button>
          </div>
        </div>

        <footer className="inspector-footer">
          {currentTx.can_delete ? (
            <DeleteTransactionButton
              transaction={currentTx}
              onDelete={async tx => {
                await onDelete(tx);
                onClose();
              }}
            />
          ) : (
            <p className="tiny">Bank or imported transaction (delete protected)</p>
          )}
        </footer>
      </aside>
    </div>
  );
}
