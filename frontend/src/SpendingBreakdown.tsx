import React, { useEffect, useMemo, useState } from 'react';
import {
  buildMonthlyPies,
  defaultFilters,
  spending,
  type TrendFilters,
  type TrendReport,
} from './trends';
import SpendingPieCharts, { type PieSliceSelection } from './SpendingPieCharts';
import TrendItemsDialog from './TrendItemsDialog';
import './trends.css';

type Props = {
  month: string;
  basis: 'actual' | 'normalized';
  revision: number;
  load: (path: string, options?: RequestInit) => Promise<any>;
};

const spendingFilterOptions: { key: 'regular' | 'exceptional' | 'refunds'; label: string; hint: string }[] = [
  { key: 'regular', label: 'Regular', hint: 'Everyday spending' },
  { key: 'exceptional', label: 'Exceptional', hint: 'One-offs & big moments' },
  { key: 'refunds', label: 'Refunds', hint: 'Subtract from spending' },
];

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

export default function SpendingBreakdown({ month, basis, revision, load }: Props) {
  const [range, setRange] = useState(6);
  const [report, setReport] = useState<TrendReport | null>(null);
  const [filters, setFilters] = useState<TrendFilters>(defaultFilters);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [drilldown, setDrilldown] = useState<{
    month: string;
    categoryId: string;
    category: string;
    basis: 'actual' | 'normalized';
    filters: TrendFilters;
    color?: string;
    shareLabel?: string;
  } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setBusy(true);
    setError('');
    setReport(null);
    load(`/reports/trends?end_month=${encodeURIComponent(month)}&months=${range}&basis=${basis}`, { signal: controller.signal })
      .then(r => { if (!controller.signal.aborted) setReport(r.data); })
      .catch(e => { if (!controller.signal.aborted) setError(e.message); })
      .finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [month, range, basis, revision, load, attempt]);

  const rankedCategories = useMemo(
    () =>
      report
        ? [...report.categories].sort(
            (a, b) =>
              Math.abs(sum(b.months.map(p => spending(p, filters)))) -
              Math.abs(sum(a.months.map(p => spending(p, filters)))),
          )
        : [],
    [report, filters],
  );

  const monthlyPies = useMemo(
    () => (report ? buildMonthlyPies(report, rankedCategories, filters) : []),
    [report, rankedCategories, filters],
  );

  function openPieSlice(slice: PieSliceSelection) {
    setDrilldown({
      month: slice.month,
      categoryId: slice.categoryId,
      category: slice.category,
      basis,
      filters: { ...filters },
      color: slice.color,
      shareLabel: slice.shareLabel,
    });
  }

  return (
    <section className="trends-overview spending-breakdown" aria-label="Monthly spending breakdown">
      <div className="trend-intro">
        <div>
          <div className="eyebrow">SPENDING SHARE</div>
          <h2>Where your money went.</h2>
          <p>Compare category percentages each month and click any slice to see what made it up.</p>
        </div>
        <div className="trend-range" role="group" aria-label="Breakdown time range">
          {[3, 6, 12].map(n => (
            <button key={n} aria-pressed={range === n} onClick={() => setRange(n)}>
              {n} months
            </button>
          ))}
        </div>
      </div>

      <div className="trend-filter-grid pie-filter-grid" role="group" aria-label="Spending breakdown filters">
        {spendingFilterOptions.map(option => (
          <button
            key={option.key}
            className={`trend-filter filter-${option.key}`}
            aria-pressed={filters[option.key]}
            onClick={() => setFilters(f => ({ ...f, [option.key]: !f[option.key] }))}
          >
            <span className="trend-filter-title">
              <i />
              {option.label}
              <b aria-hidden="true">{filters[option.key] ? '✓' : '+'}</b>
            </span>
            <small>{option.hint}</small>
          </button>
        ))}
      </div>

      {busy ? (
        <div className="panel trend-loading" role="status">Building your spending breakdown…</div>
      ) : error ? (
        <div className="panel error-text" role="alert">
          Could not load breakdown: {error}{' '}
          <button className="secondary" onClick={() => setAttempt(v => v + 1)}>Retry</button>
        </div>
      ) : (
        report && (
          <SpendingPieCharts
            pies={monthlyPies}
            basis={basis}
            filters={filters}
            onSelectSlice={openPieSlice}
          />
        )
      )}

      {drilldown && <TrendItemsDialog selection={drilldown} load={load} onClose={() => setDrilldown(null)} />}
    </section>
  );
}
