import React, { useEffect, useMemo, useState } from 'react';
import {
  categoryChartSeries,
  categoryColor,
  categoryValues,
  chartSeries,
  defaultFilters,
  formatMoney as money,
  monthLabel,
  spending,
  type ChartSeries,
  type TrendFilters,
  type TrendReport,
} from './trends';
import TrendItemsDialog from './TrendItemsDialog';
import './trends.css';

type Category = { id: string; name: string };

type Props = {
  month: string;
  basis: 'actual' | 'normalized';
  revision: number;
  load: (path: string, options?: RequestInit) => Promise<any>;
  categories?: Category[];
  onUpdateItem?: (
    itemId: string,
    patch: { category_id?: string | null; spend_type?: 'regular' | 'exceptional' },
  ) => Promise<void>;
};

const filterOptions: { key: keyof TrendFilters; label: string; hint: string }[] = [
  { key: 'regular', label: 'Regular', hint: 'Everyday spending' },
  { key: 'exceptional', label: 'Exceptional', hint: 'One-offs & big moments' },
  { key: 'refunds', label: 'Refunds', hint: 'Subtract from spending' },
  { key: 'income', label: 'Income', hint: 'Paychecks & earnings' },
  { key: 'interest', label: 'Interest', hint: 'Separate from income' },
  { key: 'transfers', label: 'Transfers', hint: 'Separate gross movements' },
];

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

export function MonthlyBars({
  months,
  series,
  label,
  onCategoryClick,
}: {
  months: string[];
  series: ChartSeries[];
  label: string;
  onCategoryClick?: (month: string, series: ChartSeries) => void;
}) {
  const [hovered, setHovered] = useState<{
    x: number;
    y: number;
    month: string;
    label: string;
    value: number;
  } | null>(null);
  const showTooltip = (month: string, item: ChartSeries, value: number, x: number, y: number) =>
    setHovered({
      x: Math.max(88, Math.min(width - 92, x)),
      y: Math.max(25, y - 48),
      month,
      label: item.label,
      value,
    });
  const groups = series.reduce<ChartSeries[][]>((all, item) => {
    const key = item.stack ? `stack:${item.stack}` : `series:${item.key}`;
    const group = all.find(
      items => (items[0].stack ? `stack:${items[0].stack}` : `series:${items[0].key}`) === key,
    );
    if (group) group.push(item);
    else all.push([item]);
    return all;
  }, []);
  const totals = months.map((_, index) =>
    groups.flatMap(group =>
      group[0].stack
        ? [
            group.reduce((a, item) => a + Math.max(0, item.values[index] || 0), 0),
            group.reduce((a, item) => a + Math.min(0, item.values[index] || 0), 0),
          ]
        : group.map(item => item.values[index] || 0),
    ),
  );
  const low = Math.min(0, ...totals.flat());
  const rawHigh = Math.max(0, ...totals.flat());
  const high = rawHigh === low ? 100 : rawHigh;
  const span = high - low;
  const groupSummaries = groups.map(group => ({
    key: group[0].stack || group[0].key,
    label:
      group[0].stack === 'spending' || group[0].key === 'spending'
        ? 'Spending'
        : group[0].key === 'transfer-in'
          ? 'Transfers in'
          : group[0].key === 'transfer-out'
            ? 'Transfers out'
            : group[0].label,
    values: months.map((_, index) => group.reduce((total, item) => total + (item.values[index] || 0), 0)),
  }));
  // Reserve a readable slot for each type label and full dollar total. Longer
  // ranges scroll instead of squeezing adjacent income/spending labels together.
  const width = Math.max(680, 100 + months.length * (groups.length * 100 + 20));
  const left = 82;
  const top = 50;
  const plotHeight = 230;
  const plotWidth = width - left - 18;
  const y = (value: number) => top + ((high - value) / span) * plotHeight;
  const groupWidth = plotWidth / Math.max(1, months.length);
  const barSlot = (groupWidth - 20) / Math.max(1, groups.length);
  const barWidth = Math.min(34, barSlot - 10);
  const baseline = y(0);
  const ticks = [high, high - span / 2, low];

  return (
    <>
      <div className="trend-legend">
        {series.map(s => (
          <span key={s.key}>
            <i style={{ background: s.color }} />
            {s.label}
          </span>
        ))}
      </div>
      <div className="trend-chart-scroll" tabIndex={0} aria-label="Monthly bar chart, scroll horizontally for more months">
        <svg className="trend-chart" viewBox={`0 0 ${width} 365`} style={{ minWidth: width }} role="img" aria-label={label}>
          {ticks.map((tick, index) => (
            <g key={index}>
              <line x1={left} x2={width - 18} y1={y(tick)} y2={y(tick)} className="trend-grid" />
              <text x={left - 12} y={y(tick) + 4} textAnchor="end" className="trend-axis">
                {money(Math.round(tick)).replace('.00', '')}
              </text>
            </g>
          ))}
          <line x1={left} x2={width - 18} y1={baseline} y2={baseline} className="trend-zero" />
          {months.map((month, index) => (
            <g key={month}>
              {groups.map((group, groupIndex) => {
                const x = left + index * groupWidth + 10 + (groupIndex + 0.5) * barSlot - barWidth / 2;
                if (!group[0].stack) {
                  const item = group[0];
                  const value = item.values[index] || 0;
                  const barY = Math.min(y(value), baseline);
                  return (
                    <rect
                      key={item.key}
                      x={x}
                      y={barY}
                      width={barWidth}
                      height={Math.abs(y(value) - baseline)}
                      rx={4}
                      fill={item.color}
                      tabIndex={0}
                      aria-label={`${monthLabel(month)} · ${item.label}: ${money(value)}`}
                      onMouseEnter={() => showTooltip(month, item, value, x + barWidth / 2, barY)}
                      onMouseLeave={() => setHovered(null)}
                      onFocus={() => showTooltip(month, item, value, x + barWidth / 2, barY)}
                      onBlur={() => setHovered(null)}
                    >
                      <title>
                        {monthLabel(month)} · {item.label}: {money(value)}
                      </title>
                    </rect>
                  );
                }
                let positive = 0;
                let negative = 0;
                return group.map(item => {
                  const value = item.values[index] || 0;
                  const from = value >= 0 ? positive : negative;
                  if (value >= 0) positive += value;
                  else negative += value;
                  const to = from + value;
                  const barY = Math.min(y(from), y(to));
                  const interactive = value !== 0 && Boolean(item.categoryId);
                  return (
                    <rect
                      key={item.key}
                      x={x}
                      y={barY}
                      width={barWidth}
                      height={Math.abs(y(to) - y(from))}
                      fill={item.color}
                      tabIndex={value !== 0 ? 0 : undefined}
                      role={interactive ? 'button' : undefined}
                      onClick={() => {
                        if (interactive) onCategoryClick?.(month, item);
                      }}
                      onKeyDown={event => {
                        if (interactive && ['Enter', ' '].includes(event.key)) {
                          event.preventDefault();
                          onCategoryClick?.(month, item);
                        }
                      }}
                      aria-label={`${monthLabel(month)} · ${item.label}: ${money(value)}`}
                      onMouseEnter={() => showTooltip(month, item, value, x + barWidth / 2, barY)}
                      onMouseLeave={() => setHovered(null)}
                      onFocus={() => showTooltip(month, item, value, x + barWidth / 2, barY)}
                      onBlur={() => setHovered(null)}
                    >
                      <title>
                        {monthLabel(month)} · {item.label}: {money(value)}
                      </title>
                    </rect>
                  );
                });
              })}
              {groupSummaries.map((summary, groupIndex) => {
                const group = groups[groupIndex];
                const center = left + index * groupWidth + 10 + (groupIndex + 0.5) * barSlot;
                const positive = group.reduce((total, item) => total + Math.max(0, item.values[index] || 0), 0);
                const negative = group.reduce((total, item) => total + Math.min(0, item.values[index] || 0), 0);
                const totalY = positive > 0 || negative === 0 ? y(positive) - 10 : y(negative) + 16;
                return (
                  <g
                    key={summary.key}
                    className="trend-bar-summary"
                    aria-label={`${monthLabel(month)} · ${summary.label} total: ${money(summary.values[index])}`}
                  >
                    <text x={center} y={totalY} textAnchor="middle" className="trend-bar-total">
                      {money(summary.values[index])}
                    </text>
                    <text x={center} y={310} textAnchor="middle" className="trend-bar-type">
                      {summary.label}
                    </text>
                  </g>
                );
              })}
              <text x={left + (index + 0.5) * groupWidth} y={340} textAnchor="middle" className="trend-axis trend-month">
                {monthLabel(month)}
              </text>
            </g>
          ))}
          {hovered && (
            <g className="trend-tooltip" pointerEvents="none" transform={`translate(${hovered.x - 84}, ${hovered.y})`}>
              <rect width="168" height="43" rx="7" />
              <text x="10" y="16">
                <tspan>{monthLabel(hovered.month)}</tspan>
                <tspan x="10" dy="17">
                  {hovered.label}: {money(hovered.value)}
                </tspan>
              </text>
            </g>
          )}
        </svg>
      </div>
      <div className="trend-table-scroll trend-month-totals">
        <table>
          <caption>{label} · monthly totals</caption>
          <thead>
            <tr>
              <th scope="col">Month</th>
              {groupSummaries.map(summary => (
                <th scope="col" key={summary.key}>
                  {summary.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {months.map((month, index) => (
              <tr key={month}>
                <th scope="row">{monthLabel(month)}</th>
                {groupSummaries.map(summary => (
                  <td key={summary.key}>
                    <strong>{money(summary.values[index])}</strong>
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="trend-totals-note">
        Totals follow the active chart filters. Spending includes all shown category segments, including negative refund amounts.
      </p>
      <details className="trend-values">
        <summary>View exact monthly amounts</summary>
        <div className="trend-table-scroll">
          <table>
            <caption>{label}</caption>
            <thead>
              <tr>
                <th scope="col">Month</th>
                {series.map(s => (
                  <th scope="col" key={s.key}>
                    {s.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {months.map((month, index) => (
                <tr key={month}>
                  <th scope="row">{monthLabel(month)}</th>
                  {series.map(s => (
                    <td key={s.key}>{money(s.values[index] || 0)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </>
  );
}

export default function TrendsOverview({
  month,
  basis,
  revision,
  load,
  categories,
  onUpdateItem,
}: Props) {
  const [range, setRange] = useState(3);
  const [report, setReport] = useState<TrendReport | null>(null);
  const [mainChartMode, setMainChartMode] = useState<'category' | 'split'>('category');
  const [drilldown, setDrilldown] = useState<{
    month: string;
    categoryId: string;
    category: string;
    basis: 'actual' | 'normalized';
    filters: TrendFilters;
    color?: string;
    shareLabel?: string;
  } | null>(null);

  function openCategory(monthKey: string, item: ChartSeries) {
    if (item.categoryId) {
      setDrilldown({
        month: monthKey,
        categoryId: item.categoryId,
        category: item.label,
        basis,
        filters: { ...filters },
        color: item.color,
      });
    }
  }

  const [filters, setFilters] = useState<TrendFilters>(defaultFilters);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  // null means all categories, [] means none. Keep choices across time-range changes.
  const [categoryIds, setCategoryIds] = useState<string[] | null>(null);
  const [search, setSearch] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    setBusy(true);
    setError('');
    setReport(null);
    load(`/reports/trends?end_month=${month}&months=${range}&basis=${basis}`, { signal: controller.signal })
      .then(r => {
        if (!controller.signal.aborted) setReport(r.data);
      })
      .catch(e => {
        if (!controller.signal.aborted) setError(e.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false);
      });
    return () => controller.abort();
  }, [month, range, basis, revision, load, attempt]);

  const availableIds = report?.categories.map(c => c.id) ?? [];
  const selectedIds = categoryIds === null ? availableIds : categoryIds.filter(id => availableIds.includes(id));
  const selectedCategoryValues = report ? categoryValues(report, selectedIds, filters) : [];
  const income = report ? sum(report.months.map(p => p.income_minor)) : 0;
  const totalSpend = report ? sum(report.months.map(p => spending(p, filters))) : 0;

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

  const selectedCategorySeries = useMemo(() => {
    if (!report) return [];
    const selected = new Set(selectedIds);
    return categoryChartSeries(rankedCategories, filters).filter(item =>
      selected.has(item.key.slice('category-'.length)),
    );
  }, [report, rankedCategories, filters, selectedIds.join('|')]);

  const series = useMemo(() => {
    if (!report) return [];
    const baseNonSpending = chartSeries(report.months, filters).filter(item => item.key !== 'spending');
    if (mainChartMode === 'split') {
      const splitSpending: ChartSeries[] = [];
      if (filters.regular) {
        splitSpending.push({
          key: 'spending-regular',
          label: 'Regular spending',
          color: 'var(--trend-spending)',
          stack: 'spending',
          values: report.months.map(
            p => p.regular_expense_minor - (filters.refunds ? p.regular_refund_minor : 0),
          ),
        });
      }
      if (filters.exceptional) {
        splitSpending.push({
          key: 'spending-exceptional',
          label: 'Exceptional spending',
          color: 'var(--trend-interest)',
          stack: 'spending',
          values: report.months.map(
            p => p.exceptional_expense_minor - (filters.refunds ? p.exceptional_refund_minor : 0),
          ),
        });
      }
      return [...baseNonSpending, ...splitSpending];
    }
    return [...baseNonSpending, ...categoryChartSeries(rankedCategories, filters)];
  }, [report, filters, rankedCategories, mainChartMode]);

  function toggleCategory(id: string) {
    setCategoryIds(selectedIds.includes(id) ? selectedIds.filter(x => x !== id) : [...selectedIds, id]);
  }

  return (
    <section className="trends-overview" aria-label="Multi-month overview">
      <div className="trend-intro">
        <div>
          <div className="eyebrow">THE BIG PICTURE</div>
          <h2>Your money, month by month.</h2>
          <p>Make room for the everyday. Understand the exceptions.</p>
        </div>
        <div className="trend-range" role="group" aria-label="Report time range">
          {[3, 6, 12].map(n => (
            <button key={n} type="button" aria-pressed={range === n} onClick={() => setRange(n)}>
              {n} months
            </button>
          ))}
        </div>
      </div>

      <div className="trend-filter-grid trend-filter-bar" role="group" aria-label="Chart transaction filters">
        {filterOptions.map(option => (
          <button
            key={option.key}
            type="button"
            className={`trend-filter trend-filter-chip filter-${option.key}`}
            aria-pressed={filters[option.key]}
            title={option.hint}
            onClick={() => setFilters(f => ({ ...f, [option.key]: !f[option.key] }))}
          >
            <i aria-hidden="true" />
            <span className="trend-filter-chip-label">{option.label}</span>
            <b aria-hidden="true">{filters[option.key] ? '✓' : '+'}</b>
          </button>
        ))}
      </div>

      {busy ? (
        <div className="panel trend-loading" role="status">
          Building your monthly picture…
        </div>
      ) : error ? (
        <div className="panel error-text" role="alert">
          Could not load trends: {error}{' '}
          <button className="secondary" onClick={() => setAttempt(v => v + 1)}>
            Retry
          </button>
        </div>
      ) : (
        report && (
          <>
            <div className="trend-stats">
              <article>
                <span>RECORDED INCOME</span>
                <strong>{filters.income ? money(income) : 'Hidden'}</strong>
                <small>Marked Income · interest separate</small>
              </article>
              <article>
                <span>{basis === 'normalized' ? 'SMOOTHED SPENDING' : 'SELECTED SPENDING'}</span>
                <strong>{money(totalSpend)}</strong>
                <small>
                  {filters.refunds ? 'After selected refunds' : 'Before refunds'} · {range} months
                </small>
              </article>
              <article>
                <span>
                  {basis === 'normalized' ? 'INCOME LESS SMOOTHED SPENDING' : 'INCOME LESS SELECTED SPENDING'}
                </span>
                <strong>{filters.income ? money(income - totalSpend) : '—'}</strong>
                <small>Not a bank balance · transfers &amp; interest excluded</small>
              </article>
            </div>

            <div className="panel trend-main-panel">
              <div className="trend-panel-head">
                <div>
                  <h3>Monthly activity by category</h3>
                  <p>
                    {monthLabel(report.start_month)} – {monthLabel(report.end_month)} ·{' '}
                    {basis === 'normalized' ? 'Smoothed spending, actual income' : 'Actual posted transactions'}
                    {mainChartMode === 'split' ? ' · Regular vs. Exceptional spending' : ''}
                  </p>
                </div>
                <div className="trend-panel-controls">
                  <div className="pie-view-toggle" role="group" aria-label="Main chart breakdown mode">
                    <button
                      type="button"
                      aria-pressed={mainChartMode === 'category'}
                      onClick={() => setMainChartMode('category')}
                    >
                      By category
                    </button>
                    <button
                      type="button"
                      aria-pressed={mainChartMode === 'split'}
                      onClick={() => setMainChartMode('split')}
                    >
                      Regular vs. Exceptional
                    </button>
                  </div>
                  <span className="trend-badge">{basis === 'normalized' ? 'Smoothed' : 'Actual'} · USD</span>
                </div>
              </div>
              {!report.months.some(p => p.record_count > 0) ? (
                <div className="empty">No recorded activity in this range. History may be missing or not imported yet.</div>
              ) : series.length ? (
                <MonthlyBars
                  months={report.months.map(p => p.month)}
                  series={series}
                  onCategoryClick={openCategory}
                  label="Income, spending and selected movements by month"
                />
              ) : (
                <div className="empty">Choose a transaction type above to build the chart.</div>
              )}
              <div className="trend-coverage">
                <span>ⓘ</span>
                <p>
                  Recorded data only. Missing history is not zero activity.
                  {report.months.some(p => p.is_current_month) ? ' The current month is still in progress.' : ''}{' '}
                  Transfers and interest never inflate spending or paycheck income.
                </p>
              </div>
              {filters.transfers && (
                <p className="tiny">
                  Transfers are gross movements in and out, not spending. Payments between linked accounts may appear on both sides.
                </p>
              )}
            </div>

            <div className="panel trend-category-panel">
              <div className="trend-panel-head">
                <div>
                  <div className="eyebrow">FOLLOW THE DETAILS</div>
                  <h3>Categories over time</h3>
                  <p>Each color is a category · follows Regular, Exceptional and Refunds above.</p>
                </div>
                <label className="trend-search">
                  <span className="sr-only">Find a category</span>
                  <input
                    type="search"
                    placeholder="Find a category…"
                    value={search}
                    onChange={e => setSearch(e.target.value)}
                  />
                </label>
              </div>
              <div className="trend-category-actions">
                <button type="button" className="text-button" onClick={() => setCategoryIds(null)}>
                  Select all
                </button>
                <button type="button" className="text-button" onClick={() => setCategoryIds([])}>
                  Clear
                </button>
                <span>
                  {report.categories.filter(c => selectedIds.includes(c.id)).length} of {report.categories.length} selected
                </span>
              </div>
              <div className="trend-category-chips" role="group" aria-label="Category filters">
                {rankedCategories
                  .map((category, index) => ({ category, index }))
                  .filter(({ category }) => category.name.toLowerCase().includes(search.toLowerCase()))
                  .map(({ category, index }) => (
                    <button
                      key={category.id}
                      type="button"
                      aria-pressed={selectedIds.includes(category.id)}
                      onClick={() => toggleCategory(category.id)}
                    >
                      <span
                        className="trend-category-swatch"
                        style={{ background: categoryColor(index) }}
                        aria-hidden="true"
                      >
                        {selectedIds.includes(category.id) ? '✓' : '+'}
                      </span>
                      {category.name}
                    </button>
                  ))}
              </div>
              <div className="trend-category-total">
                <span>Selected categories · {range}-month spending</span>
                <strong>{money(sum(selectedCategoryValues))}</strong>
              </div>
              {selectedCategorySeries.length ? (
                <MonthlyBars
                  months={report.months.map(p => p.month)}
                  series={selectedCategorySeries}
                  onCategoryClick={openCategory}
                  label="Selected category spending by month"
                />
              ) : (
                <div className="empty">Choose one or more categories to compare spending over time.</div>
              )}
              <div className="trend-table-scroll">
                <table className="trend-category-table">
                  <caption>Category breakdown · {basis === 'normalized' ? 'smoothed' : 'actual'} spending</caption>
                  <thead>
                    <tr>
                      <th scope="col">Category</th>
                      {report.months.map(p => (
                        <th scope="col" key={p.month}>
                          {monthLabel(p.month)}
                        </th>
                      ))}
                      <th scope="col">Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rankedCategories
                      .filter(c => selectedIds.includes(c.id))
                      .map(category => {
                        const values = category.months.map(p => spending(p, filters));
                        const max = Math.max(1, ...values.map(Math.abs));
                        return (
                          <tr key={category.id}>
                            <th scope="row">{category.name}</th>
                            {values.map((value, index) => (
                              <td key={index}>
                                <span
                                  className="trend-heat"
                                  style={{ opacity: (Math.abs(value) / max) * 0.19 }}
                                  aria-hidden="true"
                                />
                                {money(value)}
                              </td>
                            ))}
                            <td>
                              <strong>{money(sum(values))}</strong>
                            </td>
                          </tr>
                        );
                      })}
                  </tbody>
                </table>
              </div>
              <p className="tiny">
                Category selection affects this section only. Income, interest and transfers are excluded. Uncategorized is included as its own category when present.
              </p>
            </div>
          </>
        )
      )}

      {drilldown && (
        <TrendItemsDialog
          selection={drilldown}
          load={load}
          onClose={() => setDrilldown(null)}
          categories={categories}
          onUpdateItem={onUpdateItem}
        />
      )}
    </section>
  );
}
