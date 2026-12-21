import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  donutSlicePath,
  formatMoney as money,
  formatPercent,
  monthLabel,
  type MonthlyPieData,
  type PieSlice,
  type TrendFilters,
} from './trends';

export type PieSliceSelection = {
  month: string;
  categoryId: string;
  category: string;
  color: string;
  shareLabel?: string;
};

type HoveredCategory = {
  id: string;
  label: string;
  color: string;
};

type Props = {
  pies: MonthlyPieData[];
  basis: 'actual' | 'normalized';
  filters: TrendFilters;
  onSelectSlice: (selection: PieSliceSelection) => void;
};

function MiniDonut({ pie }: { pie: MonthlyPieData }) {
  return (
    <svg className="pie-mini" viewBox="0 0 40 40" width="38" height="38" aria-hidden="true">
      {pie.slices.length === 0 ? (
        <circle cx="20" cy="20" r="14" className="pie-empty-ring" strokeWidth="6" fill="none" />
      ) : (
        pie.slices.map(slice => (
          <path
            key={slice.categoryId}
            d={donutSlicePath(20, 20, 18, 10.5, slice.startAngle, slice.endAngle)}
            fill={slice.color}
            fillRule="evenodd"
            stroke="var(--pie-bg, var(--trend-surface))"
            strokeWidth={pie.slices.length > 1 ? 1.2 : 0}
          />
        ))
      )}
    </svg>
  );
}

function DonutChart({
  pie,
  size,
  outerRadius,
  innerRadius,
  labelThreshold,
  hoveredCategory,
  onHover,
  onSelectSlice,
}: {
  pie: MonthlyPieData;
  size: number;
  outerRadius: number;
  innerRadius: number;
  labelThreshold: number;
  hoveredCategory: HoveredCategory | null;
  onHover: (category: HoveredCategory | null) => void;
  onSelectSlice: (selection: PieSliceSelection) => void;
}) {
  const cx = size / 2;
  const cy = size / 2;
  const labelRadius = (outerRadius + innerRadius) / 2;
  const hoveredId = hoveredCategory?.id ?? null;
  const activeSlice = hoveredId ? pie.slices.find(s => s.categoryId === hoveredId) ?? null : null;
  const activeCredit = !activeSlice && hoveredId
    ? pie.negativeCategories.find(c => c.categoryId === hoveredId) ?? null
    : null;
  const compact = size < 240;

  function triggerSlice(slice: PieSlice) {
    onSelectSlice({
      month: pie.month,
      categoryId: slice.categoryId,
      category: slice.label,
      color: slice.color,
      shareLabel: `${slice.percentLabel} of ${monthLabel(pie.month)} spending`,
    });
  }

  return (
    <div className={`pie-donut-wrap${compact ? ' is-compact' : ''}`}>
      <svg
        className="pie-donut-svg"
        viewBox={`0 0 ${size} ${size}`}
        role="img"
        aria-label={`${monthLabel(pie.month)} spending breakdown by category`}
      >
        {pie.slices.length === 0 ? (
          <circle
            cx={cx}
            cy={cy}
            r={labelRadius}
            className="pie-empty-ring"
            strokeWidth={outerRadius - innerRadius}
            fill="none"
          />
        ) : (
          pie.slices.map(slice => {
            const isActive = hoveredId === slice.categoryId;
            const isDimmed = hoveredId !== null && !isActive;
            const popDistance = isActive && pie.slices.length > 1 ? (compact ? 4.5 : 6) : 0;
            const dx = popDistance ? Number((Math.cos(slice.midAngle) * popDistance).toFixed(2)) : 0;
            const dy = popDistance ? Number((Math.sin(slice.midAngle) * popDistance).toFixed(2)) : 0;
            const isSingle = pie.slices.length === 1;
            const lx = isSingle ? cx : cx + labelRadius * Math.cos(slice.midAngle);
            const ly = isSingle ? cy - labelRadius : cy + labelRadius * Math.sin(slice.midAngle);
            const showLabel = slice.share >= labelThreshold;

            return (
              <g
                key={slice.categoryId}
                className={`pie-slice-group${isActive ? ' is-active' : ''}${isDimmed ? ' is-dimmed' : ''}`}
                style={{ transform: dx || dy ? `translate(${dx}px, ${dy}px)` : undefined }}
              >
                <path
                  className="pie-slice"
                  d={donutSlicePath(cx, cy, outerRadius, innerRadius, slice.startAngle, slice.endAngle)}
                  fill={slice.color}
                  fillRule="evenodd"
                  stroke="var(--pie-bg, var(--trend-surface))"
                  strokeWidth={pie.slices.length > 1 ? (compact ? 1.5 : 2) : 0}
                  strokeLinejoin="round"
                  role="button"
                  tabIndex={0}
                  data-month={pie.month}
                  data-category-id={slice.categoryId}
                  aria-label={`${monthLabel(pie.month)} · ${slice.label}: ${money(slice.amountMinor)} (${slice.percentLabel})`}
                  onMouseEnter={() => onHover({ id: slice.categoryId, label: slice.label, color: slice.color })}
                  onMouseLeave={() => onHover(null)}
                  onFocus={() => onHover({ id: slice.categoryId, label: slice.label, color: slice.color })}
                  onBlur={() => onHover(null)}
                  onClick={() => triggerSlice(slice)}
                  onKeyDown={event => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      triggerSlice(slice);
                    }
                  }}
                >
                  <title>{`${monthLabel(pie.month)} · ${slice.label}: ${money(slice.amountMinor)} (${slice.percentLabel})`}</title>
                </path>
                {showLabel && (
                  <text
                    className="pie-slice-label"
                    x={Number(lx.toFixed(2))}
                    y={Number(ly.toFixed(2))}
                    textAnchor="middle"
                    dominantBaseline="central"
                    pointerEvents="none"
                  >
                    {slice.percentLabel}
                  </text>
                )}
              </g>
            );
          })
        )}
      </svg>
      <div className="pie-center" aria-live="polite">
        {activeSlice ? (
          <>
            <span className="pie-center-cat">
              <i style={{ background: activeSlice.color }} aria-hidden="true" />
              <span>{activeSlice.label}</span>
            </span>
            <strong className="pie-center-amount">{money(activeSlice.amountMinor)}</strong>
            <span className="pie-center-pct">{activeSlice.percentLabel}</span>
            {!compact && <small className="pie-center-hint">Click to inspect</small>}
          </>
        ) : activeCredit ? (
          <>
            <span className="pie-center-cat">
              <i style={{ background: activeCredit.color }} aria-hidden="true" />
              <span>{activeCredit.label}</span>
            </span>
            <strong className="pie-center-amount">{money(activeCredit.amountMinor)}</strong>
            <span className="pie-center-sub">Net credit</span>
          </>
        ) : hoveredCategory ? (
          <>
            <span className="pie-center-cat">
              <i style={{ background: hoveredCategory.color }} aria-hidden="true" />
              <span>{hoveredCategory.label}</span>
            </span>
            <strong className="pie-center-amount">{money(0)}</strong>
            <span className="pie-center-sub">0%</span>
          </>
        ) : (
          <>
            <span className="pie-center-month">{monthLabel(pie.month)}</span>
            <strong className="pie-center-amount">
              {pie.slices.length > 0 ? money(pie.positiveTotalMinor) : money(pie.netSpendingMinor)}
            </strong>
            <span className="pie-center-sub">
              {pie.slices.length === 0
                ? pie.negativeCategories.length > 0
                  ? 'Net credits only'
                  : 'No spending'
                : pie.slices.length === 1
                  ? '1 category'
                  : `${pie.slices.length} categories`}
            </span>
            {pie.slices.length > 0 && pie.negativeTotalMinor < 0 && (
              <small className="pie-center-net">Net {money(pie.netSpendingMinor)}</small>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function MonthPieCard({
  pie,
  hoveredCategory,
  onHover,
  onFocusMonth,
  onSelectSlice,
}: {
  pie: MonthlyPieData;
  hoveredCategory: HoveredCategory | null;
  onHover: (category: HoveredCategory | null) => void;
  onFocusMonth: (month: string) => void;
  onSelectSlice: (selection: PieSliceSelection) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const hoveredId = hoveredCategory?.id ?? null;
  const visibleSlices = expanded ? pie.slices : pie.slices.slice(0, 5);
  const hiddenCount = pie.slices.length - visibleSlices.length;

  return (
    <article className="pie-card" aria-label={`${monthLabel(pie.month)} spending pie chart`}>
      <div className="pie-card-head">
        <div>
          <h4>
            {monthLabel(pie.month)}
            {pie.isCurrentMonth && <span className="pie-now-pill">In progress</span>}
          </h4>
          <span className="pie-card-total">
            {money(pie.netSpendingMinor)} net
          </span>
        </div>
        <button
          type="button"
          className="text-button pie-focus-btn"
          onClick={() => onFocusMonth(pie.month)}
        >
          Details
        </button>
      </div>
      <DonutChart
        pie={pie}
        size={212}
        outerRadius={86}
        innerRadius={52}
        labelThreshold={0.11}
        hoveredCategory={hoveredCategory}
        onHover={onHover}
        onSelectSlice={onSelectSlice}
      />
      {pie.slices.length > 0 ? (
        <div className="pie-card-list">
          {visibleSlices.map(slice => (
            <button
              key={slice.categoryId}
              type="button"
              className={`pie-card-row${hoveredId === slice.categoryId ? ' is-active' : ''}`}
              onMouseEnter={() => onHover({ id: slice.categoryId, label: slice.label, color: slice.color })}
              onMouseLeave={() => onHover(null)}
              onFocus={() => onHover({ id: slice.categoryId, label: slice.label, color: slice.color })}
              onBlur={() => onHover(null)}
              onClick={() =>
                onSelectSlice({
                  month: pie.month,
                  categoryId: slice.categoryId,
                  category: slice.label,
                  color: slice.color,
                  shareLabel: `${slice.percentLabel} of ${monthLabel(pie.month)} spending`,
                })
              }
            >
              <span className="pie-dot" style={{ background: slice.color }} aria-hidden="true" />
              <span className="pie-card-cat">{slice.label}</span>
              <span className="pie-card-pct">{slice.percentLabel}</span>
              <span className="pie-card-amt">{money(slice.amountMinor)}</span>
            </button>
          ))}
          {hiddenCount > 0 && (
            <button type="button" className="text-button pie-more-btn" onClick={() => setExpanded(true)}>
              +{hiddenCount} more {hiddenCount === 1 ? 'category' : 'categories'}
            </button>
          )}
          {expanded && pie.slices.length > 5 && (
            <button type="button" className="text-button pie-more-btn" onClick={() => setExpanded(false)}>
              Show fewer
            </button>
          )}
        </div>
      ) : (
        <p className="pie-card-empty">
          {pie.negativeCategories.length > 0
            ? 'Only net refunds/credits in this month.'
            : 'No spending recorded in this month.'}
        </p>
      )}
      {pie.negativeCategories.length > 0 && (
        <div className="pie-card-credits">
          <span className="pie-credits-label">Net credits ({money(pie.negativeTotalMinor)})</span>
          {pie.negativeCategories.map(item => (
            <button
              key={item.categoryId}
              type="button"
              className={`pie-card-row is-credit${hoveredId === item.categoryId ? ' is-active' : ''}`}
              onMouseEnter={() => onHover({ id: item.categoryId, label: item.label, color: item.color })}
              onMouseLeave={() => onHover(null)}
              onFocus={() => onHover({ id: item.categoryId, label: item.label, color: item.color })}
              onBlur={() => onHover(null)}
              onClick={() =>
                onSelectSlice({
                  month: pie.month,
                  categoryId: item.categoryId,
                  category: item.label,
                  color: item.color,
                  shareLabel: `Net refund in ${monthLabel(pie.month)}`,
                })
              }
            >
              <span className="pie-dot" style={{ background: item.color }} aria-hidden="true" />
              <span className="pie-card-cat">{item.label}</span>
              <span className="pie-card-amt">{money(item.amountMinor)}</span>
            </button>
          ))}
        </div>
      )}
    </article>
  );
}

export default function SpendingPieCharts({ pies, basis, filters, onSelectSlice }: Props) {
  const [view, setView] = useState<'single' | 'grid'>('single');
  const [selectedMonth, setSelectedMonth] = useState<string>(() => pies[pies.length - 1]?.month ?? '');
  const [hoveredCategory, setHoveredCategory] = useState<HoveredCategory | null>(null);
  const resetHoverKey = `${selectedMonth}|${view}|${basis}|${filters.regular}|${filters.exceptional}|${filters.refunds}`;
  const lastResetKey = useRef(resetHoverKey);

  useEffect(() => {
    if (!pies.length) return;
    if (!pies.some(p => p.month === selectedMonth)) {
      setSelectedMonth(pies[pies.length - 1].month);
    }
  }, [pies, selectedMonth]);

  useEffect(() => {
    if (lastResetKey.current !== resetHoverKey) {
      lastResetKey.current = resetHoverKey;
      setHoveredCategory(null);
    }
  }, [resetHoverKey]);

  const activePie = useMemo(
    () => pies.find(p => p.month === selectedMonth) ?? pies[pies.length - 1] ?? null,
    [pies, selectedMonth],
  );

  const spendingEnabled = filters.regular || filters.exceptional;
  const hasAnyActivity = pies.some(p => p.slices.length > 0 || p.negativeCategories.length > 0);

  const showTypeSplit = Boolean(
    activePie &&
      filters.regular &&
      filters.exceptional &&
      activePie.regularNetMinor > 0 &&
      activePie.exceptionalNetMinor > 0,
  );
  const splitDenominator = activePie ? activePie.regularNetMinor + activePie.exceptionalNetMinor : 0;

  return (
    <div className="panel trend-pie-panel">
      <div className="trend-panel-head">
        <div>
          <h3>Monthly spending breakdown</h3>
          <p>
            Percentage share of spending by category · {basis === 'normalized' ? 'smoothed' : 'actual'} · click any slice or category to inspect its transactions.
          </p>
        </div>
        <div className="pie-head-controls">
          <div className="pie-view-toggle" role="group" aria-label="Pie chart layout">
            <button type="button" aria-pressed={view === 'single'} onClick={() => setView('single')}>
              By month
            </button>
            <button type="button" aria-pressed={view === 'grid'} onClick={() => setView('grid')}>
              All months
            </button>
          </div>
        </div>
      </div>

      {!spendingEnabled ? (
        <div className="empty">Enable Regular or Exceptional spending above to view monthly spending percentages.</div>
      ) : !hasAnyActivity ? (
        <div className="empty">No recorded spending in this range to break down by category.</div>
      ) : view === 'single' && activePie ? (
        <>
          <div className="pie-month-strip" role="group" aria-label="Choose a month to inspect">
            {pies.map(pie => {
              const selected = pie.month === activePie.month;
              return (
                <button
                  key={pie.month}
                  type="button"
                  className={`pie-month-pill${selected ? ' is-selected' : ''}`}
                  aria-pressed={selected}
                  onClick={() => setSelectedMonth(pie.month)}
                >
                  <MiniDonut pie={pie} />
                  <span className="pie-month-meta">
                    <span className="pie-month-name">
                      {monthLabel(pie.month)}
                      {pie.isCurrentMonth && <i className="pie-now-dot" title="Current month in progress" />}
                    </span>
                    <strong>{money(pie.netSpendingMinor)}</strong>
                  </span>
                </button>
              );
            })}
          </div>

          <div className="pie-spotlight">
            <div className="pie-spotlight-chart">
              <DonutChart
                pie={activePie}
                size={276}
                outerRadius={114}
                innerRadius={68}
                labelThreshold={0.075}
                hoveredCategory={hoveredCategory}
                onHover={setHoveredCategory}
                onSelectSlice={onSelectSlice}
              />
              {showTypeSplit && (
                <div className="pie-type-split" aria-label="Regular versus exceptional spending split">
                  <div className="pie-type-split-bar" aria-hidden="true">
                    <span
                      className="is-regular"
                      style={{ width: `${(activePie.regularNetMinor / splitDenominator) * 100}%` }}
                    />
                    <span
                      className="is-exceptional"
                      style={{ width: `${(activePie.exceptionalNetMinor / splitDenominator) * 100}%` }}
                    />
                  </div>
                  <div className="pie-type-split-labels">
                    <span>
                      <i className="is-regular" aria-hidden="true" />
                      Regular {formatPercent(activePie.regularNetMinor, splitDenominator)} ({money(activePie.regularNetMinor)})
                    </span>
                    <span>
                      <i className="is-exceptional" aria-hidden="true" />
                      Exceptional {formatPercent(activePie.exceptionalNetMinor, splitDenominator)} ({money(activePie.exceptionalNetMinor)})
                    </span>
                  </div>
                </div>
              )}
            </div>

            <div className="pie-breakdown">
              <div className="pie-breakdown-head">
                <div>
                  <h4>
                    {monthLabel(activePie.month)} categories
                    {activePie.isCurrentMonth && <span className="pie-now-pill">In progress</span>}
                  </h4>
                  <p>
                    {activePie.slices.length > 0
                      ? activePie.negativeTotalMinor < 0
                        ? `Percentages show share of ${money(activePie.positiveTotalMinor)} positive category spending (net ${money(activePie.netSpendingMinor)} after credits).`
                        : `${money(activePie.positiveTotalMinor)} across ${activePie.slices.length} ${activePie.slices.length === 1 ? 'category' : 'categories'} · tap any row to see transactions.`
                      : activePie.negativeCategories.length > 0
                        ? 'No positive net category spending this month; only net credits below.'
                        : 'No spending recorded in this month.'}
                  </p>
                </div>
              </div>

              {activePie.slices.length > 0 ? (
                <ul className="pie-rows" aria-label={`${monthLabel(activePie.month)} spending categories`}>
                  {activePie.slices.map(slice => {
                    const isActive = hoveredCategory?.id === slice.categoryId;
                    return (
                      <li key={slice.categoryId}>
                        <button
                          type="button"
                          className={`pie-row${isActive ? ' is-active' : ''}`}
                          onMouseEnter={() => setHoveredCategory({ id: slice.categoryId, label: slice.label, color: slice.color })}
                          onMouseLeave={() => setHoveredCategory(null)}
                          onFocus={() => setHoveredCategory({ id: slice.categoryId, label: slice.label, color: slice.color })}
                          onBlur={() => setHoveredCategory(null)}
                          onClick={() =>
                            onSelectSlice({
                              month: activePie.month,
                              categoryId: slice.categoryId,
                              category: slice.label,
                              color: slice.color,
                              shareLabel: `${slice.percentLabel} of ${monthLabel(activePie.month)} spending`,
                            })
                          }
                        >
                          <div className="pie-row-top">
                            <span className="pie-row-name">
                              <span className="pie-dot" style={{ background: slice.color }} aria-hidden="true" />
                              <span>{slice.label}</span>
                            </span>
                            <span className="pie-row-nums">
                              <span className="pie-row-pct">{slice.percentLabel}</span>
                              <strong className="pie-row-amt">{money(slice.amountMinor)}</strong>
                              <span className="pie-row-chevron" aria-hidden="true">›</span>
                            </span>
                          </div>
                          <div className="pie-row-track" aria-hidden="true">
                            <span
                              className="pie-row-fill"
                              style={{ width: `${Math.max(1.5, slice.share * 100)}%`, background: slice.color }}
                            />
                          </div>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                activePie.negativeCategories.length === 0 && (
                  <div className="empty pie-month-empty">No spending recorded for {monthLabel(activePie.month)}.</div>
                )
              )}

              {activePie.negativeCategories.length > 0 && (
                <div className="pie-credits-box">
                  <div className="pie-credits-head">
                    <strong>Net refunds &amp; credits</strong>
                    <span>{money(activePie.negativeTotalMinor)}</span>
                  </div>
                  <p className="tiny">
                    Categories where refunds exceeded purchases are shown separately so pie percentages remain proportional. Click any credit to inspect its items.
                  </p>
                  <div className="pie-credit-rows">
                    {activePie.negativeCategories.map(item => (
                      <button
                        key={item.categoryId}
                        type="button"
                        className={`pie-credit-row${hoveredCategory?.id === item.categoryId ? ' is-active' : ''}`}
                        onMouseEnter={() => setHoveredCategory({ id: item.categoryId, label: item.label, color: item.color })}
                        onMouseLeave={() => setHoveredCategory(null)}
                        onFocus={() => setHoveredCategory({ id: item.categoryId, label: item.label, color: item.color })}
                        onBlur={() => setHoveredCategory(null)}
                        onClick={() =>
                          onSelectSlice({
                            month: activePie.month,
                            categoryId: item.categoryId,
                            category: item.label,
                            color: item.color,
                            shareLabel: `Net refund in ${monthLabel(activePie.month)}`,
                          })
                        }
                      >
                        <span className="pie-row-name">
                          <span className="pie-dot" style={{ background: item.color }} aria-hidden="true" />
                          <span>{item.label}</span>
                        </span>
                        <span className="pie-row-nums">
                          <span className="pie-credit-badge">Net credit</span>
                          <strong className="pie-row-amt">{money(item.amountMinor)}</strong>
                          <span className="pie-row-chevron" aria-hidden="true">›</span>
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        </>
      ) : (
        <div className="pie-grid">
          {pies.map(pie => (
            <MonthPieCard
              key={pie.month}
              pie={pie}
              hoveredCategory={hoveredCategory}
              onHover={setHoveredCategory}
              onFocusMonth={month => {
                setSelectedMonth(month);
                setView('single');
              }}
              onSelectSlice={onSelectSlice}
            />
          ))}
        </div>
      )}

      <p className="tiny pie-footnote">
        Spending only — income, interest and transfers are excluded. Follows the Regular, Exceptional and Refunds filters above.
      </p>
    </div>
  );
}
