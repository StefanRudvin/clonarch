import React, { useEffect, useMemo, useState } from 'react';
import TransactionList from './TransactionList';
import { OverviewBudgetPulse } from './BudgetView';
import {
  buildMonthlyPies,
  categoryColor,
  defaultFilters,
  spending,
  type TrendFilters,
  type TrendReport,
} from './trends';
import type { ApiLoader, Basis, Category, Tx } from './types';

export type OverviewViewProps = {
  month: string;
  basis: Basis;
  report: any;
  plaid: any;
  transactions: Tx[];
  categories: Category[];
  categoriesById: Map<string, string>;
  categoryColors: Map<string, string>;
  uncategorizedCount: number;
  revision: number;
  load: ApiLoader;
  onUpdateTx: (tx: Tx, patch: object) => Promise<void>;
  onDeleteTx: (tx: Tx) => Promise<void>;
  onAllocateTx: (tx: Tx) => void;
  onSelectTx: (tx: Tx) => void;
  selectedTxId: string | null;
  onSyncPlaid: (connectionId: string) => Promise<void>;
  onNavigateBudget?: (opts?: { openEditor?: boolean }) => void;
  onNavigateTransactions: (opts?: { onlyUncategorized?: boolean }) => void;
  onNavigateBreakdown: () => void;
  onNavigateAccounts: () => void;
  onOpenAdd: () => void;
  onDrilldownCategory: (selection: {
    month: string;
    categoryId: string;
    category: string;
    color: string;
    shareLabel?: string;
  }) => void;
};

const money = (minor: number) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(minor / 100);

function formatSyncTimestamp(value: string): string {
  const normalized = /[zZ]|[+-]\d{2}:?\d{2}$/.test(value) ? value : `${value}Z`;
  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleString();
}

function summarizeInstitutionNames(connections: any[]): string {
  const names = connections
    .map(c => (c?.institution_name || 'Connected bank').trim())
    .filter(Boolean);
  if (names.length === 0) return 'Connected banks';
  if (names.length === 1) return `${names[0]} synced`;
  if (names.length === 2) return `${names[0]} & ${names[1]} synced`;
  return `${names[0]}, ${names[1]} & ${names.length - 2} more`;
}

function latestSyncTimestamp(connections: any[]): string | null {
  let latestValue: string | null = null;
  let latestMs = -Infinity;
  for (const conn of connections) {
    if (!conn?.last_success_at) continue;
    const raw = String(conn.last_success_at);
    const normalized = /[zZ]|[+-]\d{2}:?\d{2}$/.test(raw) ? raw : `${raw}Z`;
    const ms = Date.parse(normalized);
    if (!Number.isNaN(ms) && ms > latestMs) {
      latestMs = ms;
      latestValue = raw;
    }
  }
  return latestValue;
}

export default function OverviewView({
  month,
  basis,
  report,
  plaid,
  transactions,
  categoriesById,
  categoryColors,
  uncategorizedCount,
  revision,
  load,
  onUpdateTx,
  onDeleteTx,
  onAllocateTx,
  onSelectTx,
  selectedTxId,
  onSyncPlaid,
  onNavigateBudget,
  onNavigateTransactions,
  onNavigateBreakdown,
  onNavigateAccounts,
  onOpenAdd,
  onDrilldownCategory,
}: OverviewViewProps) {
  const [trendReport, setTrendReport] = useState<TrendReport | null>(null);
  const [trendLoading, setTrendLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    setTrendLoading(true);
    load(`/reports/trends?end_month=${encodeURIComponent(month)}&months=3&basis=${basis}`, {
      signal: controller.signal,
    })
      .then(res => {
        if (!controller.signal.aborted) {
          setTrendReport((res?.data as TrendReport) ?? null);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setTrendReport(null);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setTrendLoading(false);
        }
      });
    return () => controller.abort();
  }, [month, basis, revision, load]);

  const displayed = basis === 'actual' ? report?.actual : report?.normalized;
  const regular: number = displayed?.regular_minor ?? 0;
  const exceptional: number = displayed?.exceptional_minor ?? 0;
  const total: number = displayed?.total_expense_minor ?? 0;

  const incomeMinor: number = report?.actual?.income_minor ?? 0;
  const netPositionMinor: number =
    basis === 'normalized'
      ? incomeMinor - total
      : (report?.actual?.recorded_surplus_minor ?? 0);

  const regularAvgDelta = useMemo(() => {
    if (!trendReport?.months?.length) return null;
    const withData = trendReport.months.filter(point => point.record_count > 0);
    const hasPriorHistory = withData.some(point => point.month !== month);
    if (!hasPriorHistory || withData.length === 0) return null;

    const regularOnlyFilters: TrendFilters = { ...defaultFilters, exceptional: false };
    const totalRegularMinor = withData.reduce(
      (acc, point) => acc + spending(point, regularOnlyFilters),
      0,
    );
    const avgMinor = Math.round(totalRegularMinor / withData.length);
    if (avgMinor <= 0) return null;

    const diffMinor = regular - avgMinor;
    const pct = Math.round((Math.abs(diffMinor) * 100) / avgMinor);
    const direction: 'down' | 'up' | 'flat' =
      diffMinor < 0 ? 'down' : diffMinor > 0 ? 'up' : 'flat';
    return { avgMinor, pct, direction };
  }, [trendReport, month, regular]);

  const topCategories = useMemo(() => {
    if (!trendReport) return [];
    const ranked = [...trendReport.categories].sort(
      (a, b) =>
        Math.abs(b.months.reduce((sum, p) => sum + spending(p, defaultFilters), 0)) -
        Math.abs(a.months.reduce((sum, p) => sum + spending(p, defaultFilters), 0)),
    );
    const pies = buildMonthlyPies(trendReport, ranked, defaultFilters);
    const activePie = pies.find(p => p.month === month) ?? pies[pies.length - 1];
    if (!activePie) return [];
    return activePie.slices.slice(0, 5).map((slice, idx) => ({
      ...slice,
      resolvedColor: categoryColors.get(slice.categoryId) ?? slice.color ?? categoryColor(idx),
    }));
  }, [trendReport, month, categoryColors]);

  const exceptionalCount = useMemo(
    () =>
      transactions.filter(
        tx =>
          (tx.kind === 'expense' || tx.kind === 'refund') &&
          tx.spend_type === 'exceptional',
      ).length,
    [transactions],
  );

  const regPct =
    total > 0 ? Math.max(0, Math.min(100, Math.round((regular * 100) / total))) : 0;
  const excPct = total > 0 ? Math.max(0, 100 - regPct) : 0;

  const recentRows = useMemo(() => {
    const nonTransfers = transactions.filter(tx => tx.kind !== 'transfer');
    return (nonTransfers.length > 0 ? nonTransfers : transactions).slice(0, 6);
  }, [transactions]);

  const connections: any[] = Array.isArray(plaid?.connections) ? plaid.connections : [];
  const latestSync = useMemo(() => latestSyncTimestamp(connections), [connections]);

  async function handleSyncAll() {
    if (syncing || connections.length === 0) return;
    setSyncing(true);
    try {
      for (const conn of connections) {
        if (conn?.id) {
          await onSyncPlaid(conn.id);
        }
      }
    } finally {
      setSyncing(false);
    }
  }

  return (
    <div className="overview-view">
      <section className="cards" aria-label="Monthly spending summary">
        <article className="hero-card">
          <div className="card-label">
            <span>{basis === 'actual' ? 'REGULAR SPENDING' : 'SMOOTHED REGULAR'}</span>
            {regularAvgDelta && (
              <span
                className={`delta-pill ${regularAvgDelta.direction === 'up' ? 'warn' : 'good'}`}
              >
                {regularAvgDelta.direction === 'down'
                  ? `↓ ${regularAvgDelta.pct}% vs 3-mo avg`
                  : regularAvgDelta.direction === 'up'
                    ? `↑ ${regularAvgDelta.pct}% vs 3-mo avg`
                    : '0% vs 3-mo avg'}
              </span>
            )}
          </div>
          <div className="hero-number tabular-nums">{money(regular)}</div>
          <div className="card-foot">
            {regularAvgDelta
              ? `avg ${money(regularAvgDelta.avgMinor)} · everyday household expenses`
              : 'Everyday household expenses'}
          </div>
        </article>

        <article className="metric">
          <div className="card-label">EXCEPTIONAL</div>
          <div className="metric-number tabular-nums">{money(exceptional)}</div>
          <div className="card-foot">
            {exceptionalCount > 0
              ? `${exceptionalCount} one-off ${exceptionalCount === 1 ? 'item' : 'items'} this month`
              : 'One-offs & special events'}
          </div>
        </article>

        <article className="metric">
          <div className="card-label">TOTAL SPENDING</div>
          <div className="metric-number tabular-nums">{money(total)}</div>
          {total > 0 && (
            <div className="split-bar" aria-hidden="true">
              <span className="seg-regular" style={{ width: `${regPct}%` }} />
              <span className="seg-exceptional" style={{ width: `${excPct}%` }} />
            </div>
          )}
          <div className="card-foot">
            {total > 0
              ? `${regPct}% regular · ${excPct}% exceptional`
              : basis === 'actual'
                ? 'By purchase date'
                : 'Normalized monthly share'}
          </div>
        </article>
      </section>

      {onNavigateBudget && (
        <OverviewBudgetPulse
          month={month}
          basis={basis}
          revision={revision}
          load={load}
          onNavigateBudget={onNavigateBudget}
        />
      )}

      <section className="bento-grid" aria-label="Spending highlights and household status">
        <div className="panel top-categories-panel">
          <div className="panel-head">
            <div>
              <h2>Top categories</h2>
              <p>{month} · tap any row to inspect</p>
            </div>
            <button type="button" className="text-button" onClick={onNavigateBreakdown}>
              Breakdown →
            </button>
          </div>

          {topCategories.length > 0 ? (
            <ul
              className="cat-bar-list"
              aria-label={`Top spending categories for ${month}`}
            >
              {topCategories.map(item => (
                <li key={item.categoryId}>
                  <button
                    type="button"
                    className="cat-bar-btn"
                    onClick={() =>
                      onDrilldownCategory({
                        month,
                        categoryId: item.categoryId,
                        category: item.label,
                        color: item.resolvedColor,
                        shareLabel: item.percentLabel,
                      })
                    }
                  >
                    <div className="cat-bar-top">
                      <span>
                        <span
                          className="cat-dot"
                          style={{ background: item.resolvedColor }}
                          aria-hidden="true"
                        />
                        <span>{item.label}</span>
                      </span>
                      <span className="tabular-nums">
                        {money(item.amountMinor)}{' '}
                        <span className="muted">· {item.percentLabel}</span>
                      </span>
                    </div>
                    <div className="cat-track" aria-hidden="true">
                      <span
                        className="cat-fill"
                        style={{
                          width: `${Math.max(2, Math.min(100, Math.round(item.share * 100)))}%`,
                          background: item.resolvedColor,
                        }}
                      />
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          ) : trendLoading ? (
            <div className="empty" role="status">
              Loading category breakdown…
            </div>
          ) : (
            <div className="empty">
              <p>No spending recorded for {month} yet.</p>
              <button type="button" className="secondary" onClick={onOpenAdd}>
                + Add transaction
              </button>
            </div>
          )}
        </div>

        <div className="panel side-panel">
          <div className="panel-head">
            <div>
              <h2>Income &amp; status</h2>
              <p>Paychecks tracked separately</p>
            </div>
          </div>

          <div className="income-line">
            <span>Usual paydays</span>
            <strong>15th · month-end</strong>
          </div>
          <div className="income-line">
            <span>Recorded income</span>
            <strong className="tabular-nums" style={{ color: 'var(--income)' }}>
              {money(incomeMinor)}
            </strong>
          </div>
          <div className="income-line">
            <span>{basis === 'normalized' ? 'Income less smoothed' : 'Recorded surplus'}</span>
            <strong
              className="tabular-nums"
              style={{ color: netPositionMinor >= 0 ? 'var(--income)' : 'var(--text)' }}
            >
              {money(netPositionMinor)}
            </strong>
          </div>

          <div className="sync-box">
            {connections.length > 0 ? (
              <div className="connection-card">
                <div>
                  <strong>{summarizeInstitutionNames(connections)}</strong>
                  <small>
                    {latestSync
                      ? `Synced ${formatSyncTimestamp(latestSync)}`
                      : 'Connected · ready to sync'}
                  </small>
                </div>
                <button
                  type="button"
                  className="secondary"
                  disabled={syncing}
                  onClick={() => void handleSyncAll()}
                >
                  {syncing ? 'Syncing…' : 'Sync now'}
                </button>
              </div>
            ) : (
              <div className="connection-card">
                <div>
                  <strong>{plaid?.configured ? 'Plaid ready to link' : 'Local data'}</strong>
                  <small>
                    {plaid?.configured
                      ? 'Connect a bank or import a CSV in Accounts.'
                      : 'No banks linked yet. Import CSVs or add manual entries.'}
                  </small>
                </div>
                <button type="button" className="text-button" onClick={onNavigateAccounts}>
                  Manage accounts →
                </button>
              </div>
            )}
          </div>
        </div>
      </section>

      <section className="panel" aria-label="Recent transactions">
        <div className="panel-head">
          <div>
            <h2>Recent transactions</h2>
            <p>{month} · purchase date</p>
          </div>
          <div
            className="panel-head-actions"
            style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}
          >
            {uncategorizedCount > 0 && (
              <button
                type="button"
                className="filter-chip active"
                onClick={() => onNavigateTransactions({ onlyUncategorized: true })}
              >
                Review {uncategorizedCount} uncategorized
              </button>
            )}
            <button
              type="button"
              className="text-button"
              onClick={() => onNavigateTransactions()}
            >
              View all →
            </button>
          </div>
        </div>

        <TransactionList
          rows={recentRows}
          categories={categoriesById}
          showFilters={false}
          onUpdate={onUpdateTx}
          onAllocate={onAllocateTx}
          onDelete={onDeleteTx}
          onSelect={onSelectTx}
          selectedId={selectedTxId}
          compactControls
          categoryColors={categoryColors}
          emptyMessage={`No transactions recorded for ${month} yet.`}
        />
      </section>
    </div>
  );
}
