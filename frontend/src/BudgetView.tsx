import React, { useEffect, useMemo, useRef, useState } from 'react';
import './budget.css';
import TrendItemsDialog from './TrendItemsDialog';
import TransactionInspector from './TransactionInspector';
import { CloseIcon, SlidersIcon } from './Icons';
import { categoryColor, defaultFilters, type TrendFilters } from './trends';
import type {
  ApiLoader,
  Basis,
  BudgetCategoryRow,
  BudgetReport,
  BudgetSpotlightItem,
  Category,
  CategoryBudgetItem,
  MonthPace,
  Tx,
} from './types';

const money = (minor: number) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(minor / 100);

const formatShortDate = (dateStr: string) =>
  new Date(`${dateStr}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

export function parseBudgetDollarsToMinor(raw: string): number | null {
  const cleaned = raw.trim().replace(/^\$/, '').replace(/,/g, '').trim();
  if (!cleaned) return null;
  if (!/^\d+(?:\.\d{1,2})?$/.test(cleaned)) {
    throw new Error('Enter a positive USD amount with at most two decimal places (or leave blank).');
  }
  const [whole, fraction = ''] = cleaned.split('.');
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents) || cents < 1 || cents > 100_000_000_000) {
    throw new Error('Monthly preset must be between $0.01 and $1,000,000,000.00.');
  }
  return cents;
}

export function formatMinorToBudgetInput(minor: number | null): string {
  if (minor === null || minor === undefined) return '';
  if (minor % 100 === 0) return String(minor / 100);
  return `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, '0')}`;
}

export type PaceStatus = {
  tone: 'good' | 'warn' | 'over';
  label: string;
};

export function computeBudgetPaceStatus(
  spentMinor: number,
  budgetMinor: number,
  pace: MonthPace,
): PaceStatus {
  if (budgetMinor > 0 && spentMinor > budgetMinor) {
    return { tone: 'over', label: 'Over budget' };
  }
  if (pace.state === 'current') {
    const spentBps =
      budgetMinor > 0 ? Math.round((Math.max(0, spentMinor) * 10000) / budgetMinor) : 0;
    if (spentBps > pace.elapsed_ratio_bps + 500) {
      return { tone: 'warn', label: 'Watch pace' };
    }
    return { tone: 'good', label: 'On pace' };
  }
  if (pace.state === 'past') {
    return { tone: 'good', label: 'Under budget' };
  }
  return { tone: 'good', label: 'Planned' };
}

function meterWidthPct(spentMinor: number, budgetMinor: number): number {
  if (budgetMinor <= 0 || spentMinor <= 0) return 0;
  if (spentMinor >= budgetMinor) return 100;
  return Math.max(2, Math.min(100, Math.round((spentMinor * 100) / budgetMinor)));
}

function paceTickPct(pace: MonthPace): number | null {
  if (pace.state !== 'current') return null;
  return Math.max(1, Math.min(99, Math.round(pace.elapsed_ratio_bps / 100)));
}

export function OverviewBudgetPulse({
  month,
  basis,
  revision,
  load,
  onNavigateBudget,
}: {
  month: string;
  basis: Basis;
  revision: number;
  load: ApiLoader;
  onNavigateBudget: (opts?: { openEditor?: boolean }) => void;
}) {
  const [report, setReport] = useState<BudgetReport | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    load(`/reports/budget?month=${encodeURIComponent(month)}&basis=${basis}`, {
      signal: controller.signal,
    })
      .then(res => {
        if (!controller.signal.aborted && res?.data?.summary) {
          setReport(res.data as BudgetReport);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setReport(null);
        }
      });
    return () => controller.abort();
  }, [month, basis, revision, load]);

  if (!report) return null;

  const { summary, pace, exceptional_items: exceptionalItems } = report;
  const tick = paceTickPct(pace);

  if (!summary.has_budgets) {
    return (
      <section className="overview-budget-pulse" aria-label="Monthly budget status">
        <div className="pulse-left">
          <div className="pulse-headline">
            <span>Monthly budget glance</span>
            <span className="pulse-chip">
              Non-essential: <strong className="tabular-nums">{money(summary.non_essential_total_spent_minor)}</strong>
            </span>
            {summary.exceptional_total_spent_minor > 0 && (
              <span className="pulse-chip exceptional">
                Exceptional: <strong className="tabular-nums">{money(summary.exceptional_total_spent_minor)}</strong>
              </span>
            )}
          </div>
          <div className="pulse-sub">
            Set monthly category presets to see how spending is pacing at a glance.
          </div>
        </div>
        <button
          type="button"
          className="secondary"
          onClick={() => onNavigateBudget({ openEditor: true })}
        >
          Set up budgets →
        </button>
      </section>
    );
  }

  const status = computeBudgetPaceStatus(
    summary.total_budgeted_spent_minor,
    summary.total_budget_minor,
    pace,
  );
  const diffMinor = summary.total_budget_minor - summary.total_budgeted_spent_minor;
  const widthPct = meterWidthPct(summary.total_budgeted_spent_minor, summary.total_budget_minor);

  return (
    <section className="overview-budget-pulse" aria-label="Monthly budget status">
      <div className="pulse-left">
        <div className="pulse-headline">
          <span className={`pace-pill ${status.tone}`}>{status.label}</span>
          <span className="tabular-nums">
            {diffMinor >= 0
              ? `${money(diffMinor)} left of ${money(summary.total_budget_minor)} budgeted`
              : `${money(-diffMinor)} over ${money(summary.total_budget_minor)} budgeted`}
          </span>
        </div>
        <div className="budget-meter compact" aria-hidden="true">
          <span className="budget-meter-clip">
            <span className={`budget-meter-fill ${status.tone}`} style={{ width: `${widthPct}%` }} />
          </span>
          {tick !== null && <span className="budget-pace-tick" style={{ left: `${tick}%` }} />}
        </div>
        <div className="pulse-sub">
          {pace.state === 'current' && pace.day_of_month
            ? `Day ${pace.day_of_month} of ${pace.days_in_month} · `
            : ''}
          <span className="tabular-nums">{money(summary.total_budgeted_spent_minor)}</span> spent across{' '}
          {summary.budgeted_count} tracked {summary.budgeted_count === 1 ? 'category' : 'categories'}
        </div>
      </div>

      <div className="pulse-chips">
        <span className="pulse-chip">
          Non-essential:{' '}
          <strong className="tabular-nums">{money(summary.non_essential_total_spent_minor)}</strong>
          {summary.non_essential_budget_minor > 0 && (
            <span className="muted tabular-nums">/ {money(summary.non_essential_budget_minor)}</span>
          )}
        </span>
        {exceptionalItems.length > 0 && (
          <span className="pulse-chip exceptional">
            {exceptionalItems.length} exceptional ·{' '}
            <strong className="tabular-nums">{money(summary.exceptional_total_spent_minor)}</strong>
          </span>
        )}
        <button type="button" className="text-button" onClick={() => onNavigateBudget()}>
          Open budget →
        </button>
      </div>
    </section>
  );
}

type DraftRow = {
  category_id: string;
  category_name: string;
  is_essential: boolean;
  amountInput: string;
  avgMinor: number;
};

function BudgetEditorModal({
  initialItems,
  avgByCategoryId,
  categoryColors,
  load,
  onClose,
  onSaved,
}: {
  initialItems: CategoryBudgetItem[];
  avgByCategoryId: Map<string, number>;
  categoryColors: Map<string, string>;
  load: ApiLoader;
  onClose: () => void;
  onSaved: (message: string) => Promise<void>;
}) {
  const [drafts, setDrafts] = useState<DraftRow[]>(() =>
    initialItems.map(item => ({
      category_id: item.category_id,
      category_name: item.category_name,
      is_essential: item.is_essential,
      amountInput: formatMinorToBudgetInput(item.monthly_budget_minor),
      avgMinor: avgByCategoryId.get(item.category_id) ?? 0,
    })),
  );
  const [tierFilter, setTierFilter] = useState<'all' | 'non_essential' | 'essential'>('all');
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const liveTotals = useMemo(() => {
    let nonEssMinor = 0;
    let essMinor = 0;
    let count = 0;
    for (const row of drafts) {
      try {
        const parsed = parseBudgetDollarsToMinor(row.amountInput);
        if (parsed !== null) {
          count += 1;
          if (row.is_essential) essMinor += parsed;
          else nonEssMinor += parsed;
        }
      } catch {
        // Ignore invalid draft inputs in live preview footer until Save validation.
      }
    }
    return { nonEssMinor, essMinor, totalMinor: nonEssMinor + essMinor, count };
  }, [drafts]);

  const countsByTier = useMemo(() => {
    let ess = 0;
    let nonEss = 0;
    for (const row of drafts) {
      if (row.is_essential) ess += 1;
      else nonEss += 1;
    }
    return { all: drafts.length, nonEss, ess };
  }, [drafts]);

  const visibleRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return drafts.filter(row => {
      if (tierFilter === 'non_essential' && row.is_essential) return false;
      if (tierFilter === 'essential' && !row.is_essential) return false;
      if (q && !row.category_name.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [drafts, tierFilter, search]);

  function updateRow(categoryId: string, patch: Partial<DraftRow>) {
    setError('');
    setDrafts(prev =>
      prev.map(row => (row.category_id === categoryId ? { ...row, ...patch } : row)),
    );
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setError('');

    const payloadItems: {
      category_id: string;
      is_essential: boolean;
      monthly_budget_minor: number | null;
    }[] = [];

    for (const row of drafts) {
      try {
        const minor = parseBudgetDollarsToMinor(row.amountInput);
        payloadItems.push({
          category_id: row.category_id,
          is_essential: row.is_essential,
          monthly_budget_minor: minor,
        });
      } catch (err) {
        setError(`${row.category_name}: ${(err as Error).message}`);
        return;
      }
    }

    setBusy(true);
    try {
      await load('/budgets', {
        method: 'PUT',
        body: JSON.stringify({ items: payloadItems }),
      });
      const presetCount = payloadItems.filter(i => i.monthly_budget_minor !== null).length;
      onClose();
      await onSaved(
        presetCount > 0
          ? `Saved ${presetCount} monthly category ${presetCount === 1 ? 'budget' : 'budgets'}.`
          : 'Updated category settings (all monthly presets cleared).',
      );
    } catch (err) {
      setError((err as Error).message || 'Could not save category budgets.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="modal-backdrop"
      onMouseDown={e => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <form
        className="modal budget-editor-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="budget-editor-title"
        onSubmit={handleSave}
      >
        <div className="budget-editor-header">
          <button
            type="button"
            className="modal-close"
            aria-label="Close budget presets editor"
            disabled={busy}
            onClick={onClose}
          >
            <CloseIcon size={18} />
          </button>
          <div className="eyebrow">MONTHLY PRESETS</div>
          <h2 id="budget-editor-title">Edit category budgets</h2>
          <p className="muted">
            Set monthly presets for the main categories you want to watch, and tag categories as
            Non-essential or Essential. Leave minor categories blank.
          </p>

          <div className="budget-editor-toolbar">
            <div className="segmented" role="group" aria-label="Filter categories by tier">
              <button
                type="button"
                className={tierFilter === 'all' ? 'selected' : ''}
                aria-pressed={tierFilter === 'all'}
                onClick={() => setTierFilter('all')}
              >
                All ({countsByTier.all})
              </button>
              <button
                type="button"
                className={tierFilter === 'non_essential' ? 'selected' : ''}
                aria-pressed={tierFilter === 'non_essential'}
                onClick={() => setTierFilter('non_essential')}
              >
                Non-essential ({countsByTier.nonEss})
              </button>
              <button
                type="button"
                className={tierFilter === 'essential' ? 'selected' : ''}
                aria-pressed={tierFilter === 'essential'}
                onClick={() => setTierFilter('essential')}
              >
                Essential ({countsByTier.ess})
              </button>
            </div>

            <input
              type="search"
              className="budget-editor-search"
              aria-label="Filter budget categories"
              placeholder="Filter categories…"
              value={search}
              onChange={e => setSearch(e.target.value)}
            />
          </div>

          {error && (
            <p className="error-text" role="alert" style={{ marginTop: 10, marginBottom: 0 }}>
              {error}
            </p>
          )}
        </div>

        <div className="budget-editor-body">
          {visibleRows.length === 0 ? (
            <div className="empty">No categories match your filter.</div>
          ) : (
            <ul className="budget-editor-list">
              {visibleRows.map((row, idx) => {
                const dotColor = categoryColors.get(row.category_id) ?? categoryColor(idx);
                const roundedAvgDollars =
                  row.avgMinor > 0 ? Math.max(1, Math.round(row.avgMinor / 100)) : 0;

                return (
                  <li key={row.category_id} className="budget-editor-row">
                    <div className="budget-editor-cat">
                      <div className="budget-editor-cat-title">
                        <span
                          className="cat-dot"
                          style={{ background: dotColor }}
                          aria-hidden="true"
                        />
                        <span>{row.category_name}</span>
                      </div>
                      {row.avgMinor > 0 && (
                        <button
                          type="button"
                          className="budget-avg-btn tabular-nums"
                          disabled={busy}
                          aria-label={`Use 3-month average for ${row.category_name}`}
                          onClick={() =>
                            updateRow(row.category_id, { amountInput: String(roundedAvgDollars) })
                          }
                        >
                          3-mo avg {money(row.avgMinor)} · Use ${roundedAvgDollars}
                        </button>
                      )}
                    </div>

                    <div
                      className="segmented budget-editor-tier"
                      role="group"
                      aria-label={`Tier for ${row.category_name}`}
                    >
                      <button
                        type="button"
                        className={!row.is_essential ? 'selected' : ''}
                        aria-pressed={!row.is_essential}
                        disabled={busy}
                        onClick={() => updateRow(row.category_id, { is_essential: false })}
                      >
                        Non-essential
                      </button>
                      <button
                        type="button"
                        className={row.is_essential ? 'selected' : ''}
                        aria-pressed={row.is_essential}
                        disabled={busy}
                        onClick={() => updateRow(row.category_id, { is_essential: true })}
                      >
                        Essential
                      </button>
                    </div>

                    <div className="budget-input-wrap">
                      <span className="budget-input-prefix" aria-hidden="true">
                        $
                      </span>
                      <input
                        type="text"
                        inputMode="decimal"
                        className="budget-dollar-input"
                        aria-label={`Monthly budget for ${row.category_name}`}
                        placeholder="No preset"
                        disabled={busy}
                        value={row.amountInput}
                        onChange={e =>
                          updateRow(row.category_id, { amountInput: e.target.value })
                        }
                      />
                      <span className="budget-input-suffix" aria-hidden="true">
                        /mo
                      </span>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="budget-editor-footer">
          <div className="budget-editor-totals tabular-nums">
            <span>
              Non-essential: <strong>{money(liveTotals.nonEssMinor)}</strong>
            </span>
            <span>·</span>
            <span>
              Essential: <strong>{money(liveTotals.essMinor)}</strong>
            </span>
            <span>·</span>
            <span>
              Total ({liveTotals.count}): <strong>{money(liveTotals.totalMinor)}/mo</strong>
            </span>
          </div>

          <div className="budget-editor-actions">
            <button type="button" className="secondary" disabled={busy} onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="primary" disabled={busy}>
              {busy ? 'Saving…' : 'Save budgets'}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}

export type BudgetViewProps = {
  month: string;
  basis: Basis;
  categories: Category[];
  categoryColors: Map<string, string>;
  revision: number;
  openEditorNonce?: number;
  load: ApiLoader;
  onUpdateTx: (
    tx: Tx,
    patch: { category_id?: string | null; spend_type?: string; kind?: string },
  ) => Promise<void>;
  onUpdateItemById: (
    itemId: string,
    patch: { category_id?: string | null; spend_type?: 'regular' | 'exceptional' },
  ) => Promise<void>;
  onDeleteTx: (tx: Tx) => Promise<void>;
  onSaveAllocation: (tx: Tx, startMonth: string, months: number) => Promise<void>;
  onRemoveAllocation: (tx: Tx) => Promise<void>;
  onCreateRuleFromTx: (tx: Tx) => Promise<void>;
  onBudgetsSaved: (message: string) => Promise<void>;
};

export default function BudgetView({
  month,
  basis,
  categories,
  categoryColors,
  revision,
  openEditorNonce = 0,
  load,
  onUpdateTx,
  onUpdateItemById,
  onDeleteTx,
  onSaveAllocation,
  onRemoveAllocation,
  onCreateRuleFromTx,
  onBudgetsSaved,
}: BudgetViewProps) {
  const [report, setReport] = useState<BudgetReport | null>(null);
  const [budgetConfigs, setBudgetConfigs] = useState<CategoryBudgetItem[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [editorOpen, setEditorOpen] = useState(false);
  const [markingIds, setMarkingIds] = useState<Record<string, boolean>>({});
  const [selectedTxId, setSelectedTxId] = useState<string | null>(null);
  const [drilldown, setDrilldown] = useState<{
    month: string;
    categoryId: string;
    category: string;
    basis: Basis;
    filters: TrendFilters;
    color?: string;
    shareLabel?: string;
  } | null>(null);

  const handledOpenNonce = useRef(0);

  useEffect(() => {
    const controller = new AbortController();
    setError('');
    if (!report) setLoading(true);
    Promise.all([
      load(`/reports/budget?month=${encodeURIComponent(month)}&basis=${basis}`, {
        signal: controller.signal,
      }),
      load('/budgets', { signal: controller.signal }),
    ])
      .then(([reportRes, budgetsRes]) => {
        if (controller.signal.aborted) return;
        setReport((reportRes?.data as BudgetReport) ?? null);
        setBudgetConfigs(Array.isArray(budgetsRes?.data) ? budgetsRes.data : []);
      })
      .catch(err => {
        if (!controller.signal.aborted) {
          setError((err as Error).message || 'Could not load monthly budget report.');
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [month, basis, revision, attempt, load]);

  useEffect(() => {
    if (openEditorNonce > 0 && openEditorNonce !== handledOpenNonce.current && budgetConfigs) {
      handledOpenNonce.current = openEditorNonce;
      setEditorOpen(true);
    }
  }, [openEditorNonce, budgetConfigs]);

  const avgByCategoryId = useMemo(() => {
    const map = new Map<string, number>();
    for (const row of report?.categories ?? []) {
      map.set(row.category_id, row.prior_3mo_regular_avg_minor);
    }
    return map;
  }, [report]);

  const nonEssentialDelta = useMemo(() => {
    const avg = report?.summary.non_essential_3mo_avg_minor;
    if (avg === null || avg === undefined || avg <= 0 || !report) return null;
    const spent = report.summary.non_essential_total_spent_minor;
    const diff = spent - avg;
    const pct = Math.round((Math.abs(diff) * 100) / avg);
    const direction: 'down' | 'up' | 'flat' = diff < 0 ? 'down' : diff > 0 ? 'up' : 'flat';
    return { avgMinor: avg, pct, direction };
  }, [report]);

  const groupedCategories = useMemo(() => {
    if (!report) {
      return {
        nonEssentialBudgeted: [] as BudgetCategoryRow[],
        essentialBudgeted: [] as BudgetCategoryRow[],
        unbudgetedWithSpend: [] as BudgetCategoryRow[],
      };
    }
    const sortByUtilization = (a: BudgetCategoryRow, b: BudgetCategoryRow) => {
      const ratioA = a.monthly_budget_minor ? a.regular_spent_minor / a.monthly_budget_minor : 0;
      const ratioB = b.monthly_budget_minor ? b.regular_spent_minor / b.monthly_budget_minor : 0;
      if (ratioB !== ratioA) return ratioB - ratioA;
      return b.regular_spent_minor - a.regular_spent_minor;
    };
    const nonEssentialBudgeted = report.categories
      .filter(c => !c.is_essential && c.monthly_budget_minor !== null)
      .sort(sortByUtilization);
    const essentialBudgeted = report.categories
      .filter(c => c.is_essential && c.monthly_budget_minor !== null)
      .sort(sortByUtilization);
    const unbudgetedWithSpend = report.categories
      .filter(c => c.monthly_budget_minor === null && (c.regular_spent_minor !== 0 || c.tx_count > 0))
      .sort((a, b) => {
        if (a.is_essential !== b.is_essential) return a.is_essential ? 1 : -1;
        return Math.abs(b.regular_spent_minor) - Math.abs(a.regular_spent_minor);
      });
    return { nonEssentialBudgeted, essentialBudgeted, unbudgetedWithSpend };
  }, [report]);

  const selectedSpotlightTx = useMemo<Tx | null>(() => {
    if (!selectedTxId || !report) return null;
    return (
      report.exceptional_items.find(i => i.id === selectedTxId) ??
      report.large_regular_items.find(i => i.id === selectedTxId) ??
      null
    );
  }, [selectedTxId, report]);

  const tierByCategoryId = useMemo(() => {
    const map = new Map<string, boolean>();
    for (const row of report?.categories ?? []) {
      map.set(row.category_id, row.is_essential);
    }
    return map;
  }, [report]);

  function openCategoryDrilldown(row: BudgetCategoryRow, color: string) {
    const shareLabel =
      row.monthly_budget_minor !== null
        ? `${money(row.regular_spent_minor)} of ${money(row.monthly_budget_minor)} budget`
        : row.is_essential
          ? 'Essential · unbudgeted'
          : 'Non-essential · unbudgeted';
    setDrilldown({
      month,
      categoryId: row.category_id,
      category: row.category_name,
      basis,
      filters: { ...defaultFilters, regular: true, exceptional: false, refunds: true },
      color,
      shareLabel,
    });
  }

  async function handleMarkExceptional(item: BudgetSpotlightItem, e: React.MouseEvent) {
    e.stopPropagation();
    if (markingIds[item.id]) return;
    setMarkingIds(prev => ({ ...prev, [item.id]: true }));
    try {
      await onUpdateTx(item, { spend_type: 'exceptional' });
    } finally {
      setMarkingIds(prev => ({ ...prev, [item.id]: false }));
    }
  }

  function renderBudgetRow(row: BudgetCategoryRow, idx: number, tick: number | null) {
    const budget = row.monthly_budget_minor ?? 0;
    const status = computeBudgetPaceStatus(row.regular_spent_minor, budget, report!.pace);
    const fillPct = meterWidthPct(row.regular_spent_minor, budget);
    const dotColor = categoryColors.get(row.category_id) ?? categoryColor(idx);
    const diffMinor = budget - row.regular_spent_minor;

    let statusDetail: string;
    if (row.regular_spent_minor < 0) {
      statusDetail = `Net credit (${money(row.regular_spent_minor)})`;
    } else if (diffMinor >= 0) {
      statusDetail = `${money(diffMinor)} left`;
    } else {
      statusDetail = `${money(-diffMinor)} over`;
    }

    return (
      <li key={row.category_id}>
        <button
          type="button"
          className="budget-cat-btn"
          onClick={() => openCategoryDrilldown(row, dotColor)}
        >
          <div className="budget-cat-top">
            <span className="budget-cat-name-wrap">
              <span className="cat-dot" style={{ background: dotColor }} aria-hidden="true" />
              <span>{row.category_name}</span>
              {row.exceptional_spent_minor > 0 && (
                <span className="budget-exc-chip tabular-nums">
                  +{money(row.exceptional_spent_minor)} exceptional
                </span>
              )}
            </span>

            <span className="budget-cat-amounts tabular-nums">
              <span className={`budget-status-text ${status.tone}`}>{statusDetail}</span>
              <span className="muted">·</span>
              <span>
                <strong>{money(row.regular_spent_minor)}</strong>{' '}
                <span className="muted">/ {money(budget)}</span>
              </span>
            </span>
          </div>

          <div className="budget-meter" aria-hidden="true">
            <span className="budget-meter-clip">
              <span className={`budget-meter-fill ${status.tone}`} style={{ width: `${fillPct}%` }} />
            </span>
            {tick !== null && <span className="budget-pace-tick" style={{ left: `${tick}%` }} />}
          </div>
        </button>
      </li>
    );
  }

  if (loading && !report) {
    return (
      <div className="empty" role="status">
        Loading monthly budget status…
      </div>
    );
  }

  if (error && !report) {
    return (
      <div className="panel" role="alert">
        <p className="error-text">Could not load monthly budget: {error}</p>
        <button type="button" className="secondary" onClick={() => setAttempt(v => v + 1)}>
          Retry
        </button>
      </div>
    );
  }

  if (!report) return null;

  const { summary, pace, exceptional_items: exceptionalItems, large_regular_items: largeRegularItems } = report;
  const tick = paceTickPct(pace);
  const overallStatus = computeBudgetPaceStatus(
    summary.total_budgeted_spent_minor,
    summary.total_budget_minor,
    pace,
  );
  const overallDiff = summary.total_budget_minor - summary.total_budgeted_spent_minor;
  const overallFillPct = meterWidthPct(summary.total_budgeted_spent_minor, summary.total_budget_minor);
  const nonEssSharePct =
    summary.regular_total_spent_minor > 0 && summary.non_essential_total_spent_minor > 0
      ? Math.max(
          0,
          Math.min(
            100,
            Math.round(
              (summary.non_essential_total_spent_minor * 100) / summary.regular_total_spent_minor,
            ),
          ),
        )
      : 0;

  return (
    <div className="budget-view">
      <section className="cards" aria-label="Monthly budget glance summary">
        <article className="hero-card">
          <div className="card-label">
            <span>{basis === 'actual' ? 'THIS MONTH’S BUDGET' : 'SMOOTHED BUDGET'}</span>
            {summary.has_budgets && (
              <span className={`pace-pill ${overallStatus.tone}`}>{overallStatus.label}</span>
            )}
          </div>

          {summary.has_budgets ? (
            <>
              <div className="hero-number tabular-nums">
                {overallDiff >= 0
                  ? `${money(overallDiff)} left`
                  : `${money(-overallDiff)} over`}
              </div>
              <div className="budget-meter" aria-hidden="true">
                <span className="budget-meter-clip">
                  <span
                    className={`budget-meter-fill ${overallStatus.tone}`}
                    style={{ width: `${overallFillPct}%` }}
                  />
                </span>
                {tick !== null && <span className="budget-pace-tick" style={{ left: `${tick}%` }} />}
              </div>
              <div className="card-foot tabular-nums">
                {money(summary.total_budgeted_spent_minor)} of {money(summary.total_budget_minor)}{' '}
                across {summary.budgeted_count}{' '}
                {summary.budgeted_count === 1 ? 'category' : 'categories'}
                {pace.state === 'current' && pace.day_of_month
                  ? ` · Day ${pace.day_of_month}/${pace.days_in_month} (${Math.round(
                      pace.elapsed_ratio_bps / 100,
                    )}%)`
                  : ''}
              </div>
            </>
          ) : (
            <>
              <div className="hero-number" style={{ fontSize: 24 }}>
                No presets yet
              </div>
              <div className="card-foot" style={{ marginBottom: 10 }}>
                Set monthly targets for your main categories to see pace at a glance.
              </div>
              <div>
                <button
                  type="button"
                  className="primary"
                  onClick={() => setEditorOpen(true)}
                >
                  Set up budgets
                </button>
              </div>
            </>
          )}
        </article>

        <article className="metric">
          <div className="card-label">
            <span>NON-ESSENTIAL</span>
            {nonEssentialDelta && (
              <span
                className={`delta-pill ${nonEssentialDelta.direction === 'up' ? 'warn' : 'good'}`}
              >
                {nonEssentialDelta.direction === 'down'
                  ? `↓ ${nonEssentialDelta.pct}% vs 3-mo avg`
                  : nonEssentialDelta.direction === 'up'
                    ? `↑ ${nonEssentialDelta.pct}% vs 3-mo avg`
                    : '0% vs 3-mo avg'}
              </span>
            )}
          </div>
          <div className="metric-number tabular-nums">
            {money(summary.non_essential_total_spent_minor)}
          </div>
          {summary.non_essential_budget_minor > 0 && (
            <div className="budget-meter compact" aria-hidden="true">
              <span className="budget-meter-clip">
                <span
                  className={`budget-meter-fill ${
                    computeBudgetPaceStatus(
                      summary.non_essential_budgeted_spent_minor,
                      summary.non_essential_budget_minor,
                      pace,
                    ).tone
                  }`}
                  style={{
                    width: `${meterWidthPct(
                      summary.non_essential_budgeted_spent_minor,
                      summary.non_essential_budget_minor,
                    )}%`,
                  }}
                />
              </span>
              {tick !== null && <span className="budget-pace-tick" style={{ left: `${tick}%` }} />}
            </div>
          )}
          <div className="card-foot tabular-nums">
            {summary.non_essential_budget_minor > 0 ? (
              <>
                {money(summary.non_essential_budgeted_spent_minor)} /{' '}
                {money(summary.non_essential_budget_minor)} budgeted
                {summary.non_essential_unbudgeted_spent_minor !== 0 &&
                  ` · +${money(summary.non_essential_unbudgeted_spent_minor)} other`}
              </>
            ) : summary.regular_total_spent_minor > 0 ? (
              `${nonEssSharePct}% of ${money(summary.regular_total_spent_minor)} regular spending`
            ) : (
              'Discretionary everyday categories'
            )}
          </div>
        </article>

        <article className="metric">
          <div className="card-label">EXCEPTIONAL IMPACT</div>
          <div className="metric-number tabular-nums">
            {money(summary.exceptional_total_spent_minor)}
          </div>
          <div className="card-foot tabular-nums">
            {exceptionalItems.length > 0
              ? `${exceptionalItems.length} one-off ${
                  exceptionalItems.length === 1 ? 'purchase' : 'purchases'
                } · ${money(summary.overall_total_spent_minor)} combined month total`
              : `No exceptional items · ${money(summary.regular_total_spent_minor)} regular total`}
          </div>
        </article>
      </section>

      <section className="budget-bento" aria-label="Category budgets and big purchase highlights">
        <div className="panel">
          <div className="panel-head">
            <div>
              <h2>Category budgets</h2>
              <p>Regular spending · tap any row to inspect or edit purchases</p>
            </div>
            <button
              type="button"
              className="secondary"
              onClick={() => setEditorOpen(true)}
            >
              <SlidersIcon size={15} />
              <span>Edit budgets</span>
            </button>
          </div>

          {summary.has_budgets ? (
            <>
              {groupedCategories.nonEssentialBudgeted.length > 0 && (
                <div className="budget-group">
                  <div className="budget-group-head">
                    <span className="budget-group-title">Non-essential</span>
                    <span className="budget-group-totals tabular-nums">
                      {money(summary.non_essential_budgeted_spent_minor)} /{' '}
                      {money(summary.non_essential_budget_minor)}
                    </span>
                  </div>
                  <ul className="budget-cat-list" aria-label="Non-essential budgeted categories">
                    {groupedCategories.nonEssentialBudgeted.map((row, idx) =>
                      renderBudgetRow(row, idx, tick),
                    )}
                  </ul>
                </div>
              )}

              {groupedCategories.essentialBudgeted.length > 0 && (
                <div className="budget-group">
                  <div className="budget-group-head">
                    <span className="budget-group-title">Essential</span>
                    <span className="budget-group-totals tabular-nums">
                      {money(summary.essential_budgeted_spent_minor)} /{' '}
                      {money(summary.essential_budget_minor)}
                    </span>
                  </div>
                  <ul className="budget-cat-list" aria-label="Essential budgeted categories">
                    {groupedCategories.essentialBudgeted.map((row, idx) =>
                      renderBudgetRow(row, idx + 6, tick),
                    )}
                  </ul>
                </div>
              )}

              {tick !== null && pace.day_of_month && (
                <div className="budget-legend-note">
                  <span className="budget-legend-tick" aria-hidden="true" />
                  <span>
                    Vertical marker shows today (Day {pace.day_of_month} of {pace.days_in_month} ·{' '}
                    {tick}% through the month).
                  </span>
                </div>
              )}
            </>
          ) : (
            <div className="empty">
              <p>
                Choose monthly presets for your main categories (such as Dining, Shopping, Coffee,
                or Groceries) to track how the month is going.
              </p>
              <button type="button" className="primary" onClick={() => setEditorOpen(true)}>
                Set up category budgets
              </button>
            </div>
          )}

          {groupedCategories.unbudgetedWithSpend.length > 0 && (
            <div className="unbudgeted-block">
              <div className="budget-group-head" style={{ marginBottom: 4 }}>
                <span className="budget-group-title">Other regular spending (no preset)</span>
                <span className="budget-group-totals tabular-nums">
                  {money(
                    summary.non_essential_unbudgeted_spent_minor +
                      summary.essential_unbudgeted_spent_minor,
                  )}
                </span>
              </div>
              <ul className="unbudgeted-list" aria-label="Unbudgeted regular spending categories">
                {groupedCategories.unbudgetedWithSpend.map((row, idx) => {
                  const dotColor = categoryColors.get(row.category_id) ?? categoryColor(idx + 3);
                  return (
                    <li key={row.category_id}>
                      <button
                        type="button"
                        className="unbudgeted-row-btn"
                        onClick={() => openCategoryDrilldown(row, dotColor)}
                      >
                        <span className="budget-cat-name-wrap">
                          <span
                            className="cat-dot"
                            style={{ background: dotColor }}
                            aria-hidden="true"
                          />
                          <span>{row.category_name}</span>
                          <span
                            className={`tier-tag${
                              !row.is_essential ? ' non-essential' : ''
                            }`}
                          >
                            {row.category_id === 'uncategorized'
                              ? 'Needs category'
                              : row.is_essential
                                ? 'Essential'
                                : 'Non-essential'}
                          </span>
                        </span>
                        <strong className="tabular-nums">{money(row.regular_spent_minor)}</strong>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </div>

        <div className="panel">
          <div className="panel-head">
            <div>
              <h2>Exceptional &amp; big purchases</h2>
              <p>Large or one-off charges that can shift how the month looks</p>
            </div>
          </div>

          <div className="spotlight-section">
            <div className="spotlight-subhead">
              <h3>Exceptional purchases</h3>
              <span className="muted tabular-nums">
                {money(summary.exceptional_total_spent_minor)}
              </span>
            </div>
            <p className="tiny" style={{ margin: 0 }}>
              Excluded from everyday category budget bars above. Tap any item to inspect or spread
              across months.
            </p>

            {exceptionalItems.length > 0 ? (
              <ul className="spotlight-list" aria-label="Exceptional purchases this month">
                {exceptionalItems.map(item => {
                  const title = item.merchant || item.description;
                  const isRefund = item.contribution_minor < 0;
                  const isSmoothedShare =
                    basis === 'normalized' &&
                    item.allocation !== null &&
                    item.contribution_minor !== -item.amount_minor;
                  return (
                    <li
                      key={item.id}
                      className="spotlight-card exceptional"
                      onClick={() => setSelectedTxId(item.id)}
                    >
                      <div className="spotlight-main">
                        <div className="spotlight-title">{title}</div>
                        <div className="spotlight-meta">
                          <span>{formatShortDate(item.purchase_date)}</span>
                          <span>·</span>
                          <span>{item.account_name}</span>
                          <span>·</span>
                          <span>{item.category}</span>
                          {isSmoothedShare && (
                            <span className="tier-tag">
                              Smoothed share (orig {money(-item.amount_minor)})
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="spotlight-right">
                        <span
                          className={`spotlight-amount tabular-nums${isRefund ? ' refund' : ''}`}
                        >
                          {isRefund
                            ? `-${money(Math.abs(item.contribution_minor))}`
                            : money(item.contribution_minor)}
                        </span>
                      </div>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <div className="empty" style={{ padding: '20px 12px' }}>
                No exceptional purchases recorded for {month}.
              </div>
            )}
          </div>

          {largeRegularItems.length > 0 && (
            <div className="spotlight-section">
              <div className="spotlight-subhead">
                <h3>Large regular purchases ($250+)</h3>
                <span className="muted">{largeRegularItems.length} flagged</span>
              </div>
              <p className="tiny" style={{ margin: 0 }}>
                Currently counted in Regular category spending. Mark as Exceptional if any are
                one-offs.
              </p>

              <ul className="spotlight-list" aria-label="Large regular purchases to review">
                {largeRegularItems.map(item => {
                  const title = item.merchant || item.description;
                  const catKey = item.category_id ?? 'uncategorized';
                  const isEss = tierByCategoryId.get(catKey) ?? false;
                  const isMarking = Boolean(markingIds[item.id]);

                  return (
                    <li
                      key={item.id}
                      className="spotlight-card"
                      onClick={() => setSelectedTxId(item.id)}
                    >
                      <div className="spotlight-main">
                        <div className="spotlight-title">{title}</div>
                        <div className="spotlight-meta">
                          <span>{formatShortDate(item.purchase_date)}</span>
                          <span>·</span>
                          <span>{item.account_name}</span>
                          <span>·</span>
                          <span>{item.category}</span>
                          <span className={`tier-tag${!isEss ? ' non-essential' : ''}`}>
                            {isEss ? 'Essential' : 'Non-essential'}
                          </span>
                        </div>
                      </div>
                      <div className="spotlight-right">
                        <span className="spotlight-amount tabular-nums">
                          {money(item.contribution_minor)}
                        </span>
                        <button
                          type="button"
                          className="mark-exceptional-btn"
                          disabled={isMarking}
                          aria-label={`Mark ${title} as exceptional`}
                          onClick={e => void handleMarkExceptional(item, e)}
                        >
                          {isMarking ? 'Saving…' : 'Mark exceptional'}
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </div>
      </section>

      {editorOpen && budgetConfigs && (
        <BudgetEditorModal
          initialItems={budgetConfigs}
          avgByCategoryId={avgByCategoryId}
          categoryColors={categoryColors}
          load={load}
          onClose={() => setEditorOpen(false)}
          onSaved={async message => {
            setAttempt(v => v + 1);
            await onBudgetsSaved(message);
          }}
        />
      )}

      {drilldown && (
        <TrendItemsDialog
          selection={drilldown}
          load={load}
          categories={categories}
          onUpdateItem={onUpdateItemById}
          onClose={() => setDrilldown(null)}
        />
      )}

      <TransactionInspector
        transaction={selectedSpotlightTx}
        categories={categories}
        onClose={() => setSelectedTxId(null)}
        onUpdate={onUpdateTx}
        onDelete={onDeleteTx}
        onSaveAllocation={onSaveAllocation}
        onRemoveAllocation={onRemoveAllocation}
        onCreateRuleFromTx={onCreateRuleFromTx}
      />
    </div>
  );
}
