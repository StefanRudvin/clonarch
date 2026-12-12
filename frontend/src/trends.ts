export type TrendPoint = {
  month: string; record_count: number; is_current_month?: boolean;
  regular_expense_minor: number; exceptional_expense_minor: number;
  regular_refund_minor: number; exceptional_refund_minor: number;
  income_minor: number; interest_minor: number;
  transfer_in_minor: number; transfer_out_minor: number;
};
export type TrendCategory = { id: string; name: string; months: TrendPoint[] };
export type TrendReport = {
  basis: 'actual' | 'normalized'; currency: string; timezone: string;
  start_month: string; end_month: string; months: TrendPoint[];
  categories: TrendCategory[]; warnings: string[];
};
export type TrendFilters = { regular: boolean; exceptional: boolean; refunds: boolean; income: boolean; interest: boolean; transfers: boolean };
export const defaultFilters: TrendFilters = { regular: true, exceptional: true, refunds: true, income: true, interest: false, transfers: false };
export const formatMoney = (cents: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(cents / 100);
export const monthLabel = (month: string) => new Date(`${month}-15T12:00:00`).toLocaleDateString('en-US', { month: 'short', year: '2-digit' });
export function spending(point: TrendPoint, filters: TrendFilters): number {
  return (filters.regular ? point.regular_expense_minor - (filters.refunds ? point.regular_refund_minor : 0) : 0)
    + (filters.exceptional ? point.exceptional_expense_minor - (filters.refunds ? point.exceptional_refund_minor : 0) : 0);
}
export type ChartSeries = { key: string; label: string; color: string; values: number[]; stack?: string; categoryId?: string };
export function chartSeries(points: TrendPoint[], filters: TrendFilters): ChartSeries[] {
  const series: ChartSeries[] = [];
  if (filters.income) series.push({ key: 'income', label: 'Income', color: 'var(--trend-income)', values: points.map(p => p.income_minor) });
  if (filters.regular || filters.exceptional) series.push({ key: 'spending', label: filters.refunds ? 'Net spending' : 'Spending before refunds', color: 'var(--trend-spending)', values: points.map(p => spending(p, filters)) });
  if (filters.interest) series.push({ key: 'interest', label: 'Interest', color: 'var(--trend-interest)', values: points.map(p => p.interest_minor) });
  if (filters.transfers) {
    series.push({ key: 'transfer-in', label: 'Transfers in (gross)', color: 'var(--trend-transfer-in)', values: points.map(p => p.transfer_in_minor) });
    series.push({ key: 'transfer-out', label: 'Transfers out (gross)', color: 'var(--trend-transfer-out)', values: points.map(p => p.transfer_out_minor) });
  }
  return series;
}
const categoryPalette = ['#4f83cc', '#e07a5f', '#59a14f', '#b07aa1', '#f2a541', '#4eaba0', '#8b78c6', '#d45087', '#78909c', '#a07d4f', '#6c9b5d', '#cf6b45'];
export function categoryColor(index: number): string { return categoryPalette[index % categoryPalette.length]; }
export function categoryChartSeries(categories: TrendCategory[], filters: TrendFilters): ChartSeries[] {
  if (!filters.regular && !filters.exceptional) return [];
  return categories.map((category, index) => ({
    key: `category-${category.id}`, categoryId: category.id, label: category.name, color: categoryColor(index), stack: 'spending',
    values: category.months.map(point => spending(point, filters)),
  }));
}
export function categoryValues(report: TrendReport, ids: string[], filters: TrendFilters): number[] {
  const selected = new Set(ids);
  return report.months.map((_, index) => report.categories.reduce((sum, category) => sum + (selected.has(category.id) ? spending(category.months[index], filters) : 0), 0));
}

export type PieSlice = {
  categoryId: string; label: string; color: string; amountMinor: number;
  share: number; percentLabel: string;
  startAngle: number; endAngle: number; midAngle: number;
  regularMinor: number; exceptionalMinor: number;
};
export type NegativeCategoryItem = { categoryId: string; label: string; color: string; amountMinor: number };
export type MonthlyPieData = {
  month: string; isCurrentMonth: boolean; recordCount: number;
  netSpendingMinor: number; positiveTotalMinor: number; negativeTotalMinor: number;
  regularNetMinor: number; exceptionalNetMinor: number;
  slices: PieSlice[]; negativeCategories: NegativeCategoryItem[];
};

export function formatPercent(numeratorMinor: number, denominatorMinor: number): string {
  if (denominatorMinor <= 0 || numeratorMinor <= 0) return '0%';
  if (numeratorMinor === denominatorMinor) return '100%';
  const pct = (numeratorMinor * 100) / denominatorMinor;
  if (pct < 0.1) return '<0.1%';
  return `${pct.toFixed(1)}%`;
}

export function buildMonthlyPies(report: TrendReport, rankedCategories: TrendCategory[], filters: TrendFilters): MonthlyPieData[] {
  const colorById = new Map(rankedCategories.map((category, index) => [category.id, categoryColor(index)]));
  const spendingEnabled = filters.regular || filters.exceptional;
  return report.months.map((monthPoint, monthIndex) => {
    const regularNetMinor = filters.regular ? monthPoint.regular_expense_minor - (filters.refunds ? monthPoint.regular_refund_minor : 0) : 0;
    const exceptionalNetMinor = filters.exceptional ? monthPoint.exceptional_expense_minor - (filters.refunds ? monthPoint.exceptional_refund_minor : 0) : 0;
    if (!spendingEnabled) {
      return {
        month: monthPoint.month, isCurrentMonth: Boolean(monthPoint.is_current_month), recordCount: monthPoint.record_count,
        netSpendingMinor: 0, positiveTotalMinor: 0, negativeTotalMinor: 0,
        regularNetMinor: 0, exceptionalNetMinor: 0, slices: [], negativeCategories: [],
      };
    }
    const positive: { categoryId: string; label: string; color: string; amountMinor: number; regularMinor: number; exceptionalMinor: number }[] = [];
    const negative: NegativeCategoryItem[] = [];
    for (const category of rankedCategories) {
      const point = category.months[monthIndex];
      if (!point) continue;
      const regularMinor = filters.regular ? point.regular_expense_minor - (filters.refunds ? point.regular_refund_minor : 0) : 0;
      const exceptionalMinor = filters.exceptional ? point.exceptional_expense_minor - (filters.refunds ? point.exceptional_refund_minor : 0) : 0;
      const amountMinor = regularMinor + exceptionalMinor;
      const color = colorById.get(category.id) ?? categoryColor(0);
      if (amountMinor > 0) {
        positive.push({ categoryId: category.id, label: category.name, color, amountMinor, regularMinor, exceptionalMinor });
      } else if (amountMinor < 0) {
        negative.push({ categoryId: category.id, label: category.name, color, amountMinor });
      }
    }
    positive.sort((a, b) => b.amountMinor - a.amountMinor || a.label.localeCompare(b.label));
    negative.sort((a, b) => a.amountMinor - b.amountMinor || a.label.localeCompare(b.label));
    const positiveTotalMinor = positive.reduce((acc, item) => acc + item.amountMinor, 0);
    const negativeTotalMinor = negative.reduce((acc, item) => acc + item.amountMinor, 0);
    const netSpendingMinor = positiveTotalMinor + negativeTotalMinor;
    let cursor = -Math.PI / 2;
    const slices: PieSlice[] = positive.map(item => {
      const share = positiveTotalMinor > 0 ? item.amountMinor / positiveTotalMinor : 0;
      const sweep = share * Math.PI * 2;
      const startAngle = cursor;
      const endAngle = cursor + sweep;
      cursor = endAngle;
      return {
        ...item,
        share,
        percentLabel: formatPercent(item.amountMinor, positiveTotalMinor),
        startAngle,
        endAngle,
        midAngle: startAngle + sweep / 2,
      };
    });
    return {
      month: monthPoint.month,
      isCurrentMonth: Boolean(monthPoint.is_current_month),
      recordCount: monthPoint.record_count,
      netSpendingMinor,
      positiveTotalMinor,
      negativeTotalMinor,
      regularNetMinor,
      exceptionalNetMinor,
      slices,
      negativeCategories: negative,
    };
  });
}

const fmtCoord = (value: number) => Number(value.toFixed(3));
export function donutSlicePath(cx: number, cy: number, outerRadius: number, innerRadius: number, startAngle: number, endAngle: number): string {
  const sweep = endAngle - startAngle;
  if (!Number.isFinite(sweep) || sweep <= 0 || outerRadius <= 0 || innerRadius < 0 || innerRadius >= outerRadius) return '';
  if (sweep >= Math.PI * 2 - 1e-6) {
    return [
      `M ${fmtCoord(cx)} ${fmtCoord(cy - outerRadius)}`,
      `A ${fmtCoord(outerRadius)} ${fmtCoord(outerRadius)} 0 1 1 ${fmtCoord(cx)} ${fmtCoord(cy + outerRadius)}`,
      `A ${fmtCoord(outerRadius)} ${fmtCoord(outerRadius)} 0 1 1 ${fmtCoord(cx)} ${fmtCoord(cy - outerRadius)} Z`,
      innerRadius > 0
        ? `M ${fmtCoord(cx)} ${fmtCoord(cy - innerRadius)} A ${fmtCoord(innerRadius)} ${fmtCoord(innerRadius)} 0 1 0 ${fmtCoord(cx)} ${fmtCoord(cy + innerRadius)} A ${fmtCoord(innerRadius)} ${fmtCoord(innerRadius)} 0 1 0 ${fmtCoord(cx)} ${fmtCoord(cy - innerRadius)} Z`
        : '',
    ].filter(Boolean).join(' ');
  }
  const x0 = cx + outerRadius * Math.cos(startAngle);
  const y0 = cy + outerRadius * Math.sin(startAngle);
  const x1 = cx + outerRadius * Math.cos(endAngle);
  const y1 = cy + outerRadius * Math.sin(endAngle);
  const x2 = cx + innerRadius * Math.cos(endAngle);
  const y2 = cy + innerRadius * Math.sin(endAngle);
  const x3 = cx + innerRadius * Math.cos(startAngle);
  const y3 = cy + innerRadius * Math.sin(startAngle);
  const largeArc = sweep > Math.PI ? 1 : 0;
  return `M ${fmtCoord(x0)} ${fmtCoord(y0)} A ${fmtCoord(outerRadius)} ${fmtCoord(outerRadius)} 0 ${largeArc} 1 ${fmtCoord(x1)} ${fmtCoord(y1)} L ${fmtCoord(x2)} ${fmtCoord(y2)} A ${fmtCoord(innerRadius)} ${fmtCoord(innerRadius)} 0 ${largeArc} 0 ${fmtCoord(x3)} ${fmtCoord(y3)} Z`;
}
