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
