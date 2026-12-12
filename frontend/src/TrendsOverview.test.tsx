// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import TrendsOverview, { MonthlyBars } from './TrendsOverview';
import { buildMonthlyPies, categoryChartSeries, categoryColor, categoryValues, chartSeries, defaultFilters, donutSlicePath, formatPercent, spending, type TrendPoint, type TrendReport } from './trends';

afterEach(cleanup);
const point = (overrides: Partial<TrendPoint> = {}): TrendPoint => ({ month: '2026-10', record_count: 5,
  regular_expense_minor: 10000, exceptional_expense_minor: 5000, regular_refund_minor: 1000,
  exceptional_refund_minor: 500, income_minor: 25000, interest_minor: 200, transfer_in_minor: 99000, transfer_out_minor: 99000, ...overrides });
const report: TrendReport = { currency: 'USD', timezone: 'America/New_York', basis: 'actual', start_month: '2026-10', end_month: '2026-10',
  months: [point()], categories: [
    { id: 'food', name: 'Food', months: [point({ regular_expense_minor: 10000, exceptional_expense_minor: 0, regular_refund_minor: 1000, exceptional_refund_minor: 0 })] },
    { id: 'travel', name: 'Travel', months: [point({ regular_expense_minor: 0, exceptional_expense_minor: 5000, regular_refund_minor: 0, exceptional_refund_minor: 500 })] },
  ], warnings: [] };

describe('trend arithmetic', () => {
  it('keeps income, interest and both transfer sides out of spending', () => {
    expect(spending(point(), defaultFilters)).toBe(13500);
    expect(spending(point(), { ...defaultFilters, exceptional: false })).toBe(9000);
    expect(spending(point(), { ...defaultFilters, refunds: false })).toBe(15000);
    expect(spending(point({ regular_expense_minor: 0, exceptional_expense_minor: 0 }), defaultFilters)).toBe(-1500);
    const series = chartSeries([point()], { ...defaultFilters, transfers: true, interest: true });
    expect(series.find(s => s.key === 'spending')?.values).toEqual([13500]);
    expect(series.find(s => s.key === 'income')?.values).toEqual([25000]);
    expect(series.find(s => s.key === 'transfer-out')?.values).toEqual([99000]);
  });
  it('creates distinct color-coded category series and respects spending toggles', () => {
    const colored = categoryChartSeries(report.categories, defaultFilters);
    expect(colored.map(series => series.label)).toEqual(['Food', 'Travel']);
    expect(colored.map(series => series.color)).toEqual([categoryColor(0), categoryColor(1)]);
    expect(colored.every(series => series.stack === 'spending')).toBe(true);
    expect(categoryChartSeries(report.categories, { ...defaultFilters, regular: false, exceptional: false })).toEqual([]);
  });
  it('aggregates selected categories only and respects spending toggles', () => {
    expect(categoryValues(report, ['food'], defaultFilters)).toEqual([9000]);
    expect(categoryValues(report, [], defaultFilters)).toEqual([0]);
    expect(categoryValues(report, ['food', 'travel'], { ...defaultFilters, exceptional: false })).toEqual([9000]);
  });
});

describe('chart edge cases', () => {
  it('labels main income/spending bars and always shows their per-month totals', () => {
    const { container } = render(<MonthlyBars months={['2026-09', '2026-10']} series={[
      { key: 'income', label: 'Income', color: '#333', values: [25000, 30000] },
      { key: 'food', label: 'Food', color: '#123456', stack: 'spending', values: [9000, 0] },
      { key: 'travel', label: 'Travel', color: '#abcdef', stack: 'spending', values: [4500, -1200] },
    ]} label="Monthly activity"/>);
    expect(Array.from(container.querySelectorAll('.trend-bar-type')).map(node => node.textContent)).toEqual(['Income', 'Spending', 'Income', 'Spending']);
    expect(Array.from(container.querySelectorAll('.trend-bar-total')).map(node => node.textContent)).toEqual(['$250.00', '$135.00', '$300.00', '-$12.00']);
    const table = screen.getByRole('table', { name: 'Monthly activity · monthly totals' });
    expect(table.closest('details')).toBeNull();
    expect(within(table).getAllByRole('columnheader').map(node => node.textContent)).toEqual(['Month', 'Income', 'Spending']);
    expect(within(table).getAllByRole('row').slice(1).map(node => node.textContent)).toEqual(['Sep 26$250.00$135.00', 'Oct 26$300.00-$12.00']);
    const labels = Array.from(container.querySelectorAll('.trend-bar-summary')).slice(0, 2);
    const positions = labels.map(node => Number(node.querySelector('text')?.getAttribute('x')));
    expect(positions[1] - positions[0]).toBeGreaterThanOrEqual(100);
  });
  it('sums positive and negative category segments rather than treating gross stack height as net spending', () => {
    const { container } = render(<MonthlyBars months={['2026-10']} series={[
      { key: 'purchase', label: 'Purchases', color: '#123456', stack: 'spending', values: [9000] },
      { key: 'refund', label: 'Refunds', color: '#abcdef', stack: 'spending', values: [-1500] },
    ]} label="Net spending"/>);
    expect(container.querySelector('.trend-bar-total')?.textContent).toBe('$75.00');
    const table = screen.getByRole('table', { name: 'Net spending · monthly totals' });
    expect(within(table).getByRole('cell').textContent).toBe('$75.00');
  });
  it('renders refund-heavy months below zero with exact values available', () => {
    const { container } = render(<MonthlyBars months={['2026-10']} series={[{ key: 'net', label: 'Net spending', color: '#999', values: [-1500] }]} label="Refund-heavy month"/>);
    expect(container.querySelector('rect')?.getAttribute('height')).toBe('230');
    expect(screen.getByRole('table', { name: 'Refund-heavy month' }).textContent).toContain('-$15.00');
  });
  it('stacks category amounts in category colors and exposes per-category values', () => {
    const { container } = render(<MonthlyBars months={['2026-10']} series={[
      { key: 'food', label: 'Food', color: '#123456', stack: 'spending', values: [9000] },
      { key: 'travel', label: 'Travel', color: '#abcdef', stack: 'spending', values: [4500] },
    ]} label="Category spending"/>);
    const bars = Array.from(container.querySelectorAll('svg rect'));
    expect(bars.map(bar => bar.getAttribute('fill'))).toEqual(['#123456', '#abcdef']);
    expect(bars.map(bar => bar.querySelector('title')?.textContent)).toEqual(['Oct 26 · Food: $90.00', 'Oct 26 · Travel: $45.00']);
    expect(Number(bars[1].getAttribute('y'))).toBeLessThan(Number(bars[0].getAttribute('y')));
  });
  it('shows a visible category, month, and amount tooltip when a bar is hovered or focused', () => {
    const { container } = render(<MonthlyBars months={['2026-10']} series={[
      { key: 'food', label: 'Food', color: '#123456', stack: 'spending', values: [9000] },
    ]} label="Category spending"/>);
    const bar = container.querySelector('svg rect[aria-label*="Food"]')!;
    fireEvent.mouseEnter(bar);
    expect(container.querySelector('.trend-tooltip')?.textContent).toContain('Oct 26Food: $90.00');
    fireEvent.mouseLeave(bar);
    expect(container.querySelector('.trend-tooltip')).toBeNull();
    fireEvent.focus(bar);
    expect(container.querySelector('.trend-tooltip')?.textContent).toContain('Food: $90.00');
  });
  it('uses a finite nonnegative scale for a zero month', () => {
    const { container } = render(<MonthlyBars months={['2026-10']} series={[{ key: 'net', label: 'Net spending', color: '#999', values: [0] }]} label="Zero month"/>);
    expect(container.querySelector('rect')?.getAttribute('height')).toBe('0');
    expect(container.innerHTML).not.toContain('NaN');
    expect(container.querySelector('svg')?.textContent).not.toContain('-$');
  });
});

describe('overview controls', () => {
  it('defaults to three months and changes range, kinds and categories', async () => {
    const load = vi.fn().mockResolvedValue({ data: report });
    render(<TrendsOverview month="2026-10" basis="actual" revision={0} load={load}/>);
    await screen.findByRole('heading', { name: 'Categories over time' });
    expect(load.mock.calls[0][0]).toBe('/reports/trends?end_month=2026-10&months=3&basis=actual');
    const kindFilters = screen.getByRole('group', { name: 'Chart transaction filters' });
    fireEvent.click(within(kindFilters).getByRole('button', { name: /Exceptional/ }));
    expect(within(kindFilters).getByRole('button', { name: /Exceptional/ }).getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(screen.getByText('Choose one or more categories to compare spending over time.')).toBeTruthy();
    const categoryFilters = screen.getByRole('group', { name: 'Category filters' });
    fireEvent.click(within(categoryFilters).getByRole('button', { name: /Food/ }));
    expect(within(categoryFilters).getByRole('button', { name: /Food/ }).getAttribute('aria-pressed')).toBe('true');
    const categoryChart = screen.getByRole('img', { name: 'Selected category spending by month' });
    const categoryBars = categoryChart.querySelectorAll('rect[aria-label*="Food"]');
    expect(categoryBars.length).toBe(1);
    expect(categoryBars[0].getAttribute('fill')).toBe(categoryColor(0));
    fireEvent.mouseEnter(categoryBars[0]);
    expect(categoryChart.closest('section')?.querySelector('.trend-tooltip')?.textContent).toContain('Food: $90.00');
    fireEvent.change(screen.getByRole('searchbox', { name: 'Find a category' }), { target: { value: 'trav' } });
    expect(within(categoryFilters).queryByRole('button', { name: /Food/ })).toBeNull();
    const travelChip = within(categoryFilters).getByRole('button', { name: /Travel/ });
    expect(travelChip).toBeTruthy();
    const travelSwatch = travelChip.querySelector('.trend-category-swatch') as HTMLElement;
    expect(travelSwatch.style.background).toBe('rgb(224, 122, 95)'); // categoryColor(1), preserved despite filtering
    fireEvent.click(screen.getByRole('button', { name: '3 months' }));
    await waitFor(() => expect(load.mock.calls.at(-1)?.[0]).toContain('months=3'));
  });
  it('opens matching items from category segments in both charts, with keyboard access', async () => {
    const load = vi.fn().mockImplementation((path: string) => Promise.resolve({ data: path.includes('/items?') ? {
      items: [{ id: 'synthetic', description: 'Synthetic groceries', merchant: null, account_name: 'Test card', purchase_date: '2026-10-10', amount_minor: -9000, contribution_minor: 9000, kind: 'expense', spend_type: 'regular' }], total: 1, total_contribution_minor: 9000,
    } : report }));
    render(<TrendsOverview month="2026-10" basis="normalized" revision={0} load={load}/>);
    await screen.findByRole('heading', { name: 'Categories over time' });
    for (const label of ['Income, spending and selected movements by month', 'Selected category spending by month']) {
      const bar = screen.getByRole('img', { name: label }).querySelector('rect[aria-label*="Food"]')!;
      if (label.startsWith('Income')) fireEvent.click(bar); else fireEvent.keyDown(bar, { key: 'Enter' });
      const dialog = await screen.findByRole('dialog');
      await within(dialog).findByText('Synthetic groceries');
      expect(within(dialog).getByText('1 items · $90.00 net spending')).toBeTruthy();
      expect(load.mock.calls.at(-1)?.[0]).toContain('category_id=food&basis=normalized&regular=true&exceptional=true&refunds=true');
      fireEvent.click(within(dialog).getByRole('button', { name: 'Close transaction details' }));
      expect(screen.queryByRole('dialog')).toBeNull();
    }
  });
  it('shows a recoverable error instead of treating failed fetches as zero spending', async () => {
    const load = vi.fn().mockRejectedValue(new Error('Synthetic network failure'));
    render(<TrendsOverview month="2026-10" basis="actual" revision={0} load={load}/>);
    expect((await screen.findByRole('alert')).textContent).toContain('Synthetic network failure');
    load.mockResolvedValueOnce({ data: report });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByRole('heading', { name: 'Categories over time' });
  });
  it('reloads for month, basis and ledger changes and offers exact accessible values', async () => {
    const load = vi.fn().mockResolvedValue({ data: report });
    const { rerender } = render(<TrendsOverview month="2026-10" basis="actual" revision={0} load={load}/>);
    await screen.findByRole('heading', { name: 'Categories over time' });
    expect(screen.getAllByText('View exact monthly amounts')).toHaveLength(2);
    rerender(<TrendsOverview month="2026-09" basis="normalized" revision={1} load={load}/>);
    await waitFor(() => expect(load.mock.calls.at(-1)?.[0]).toBe('/reports/trends?end_month=2026-09&months=3&basis=normalized'));
    await screen.findByRole('heading', { name: 'Categories over time' });
  });
});

describe('monthly spending pie charts', () => {
  const multiMonthReport: TrendReport = {
    currency: 'USD', timezone: 'America/New_York', basis: 'actual', start_month: '2026-09', end_month: '2026-10',
    months: [
      point({ month: '2026-09', regular_expense_minor: 4000, exceptional_expense_minor: 6000, regular_refund_minor: 0, exceptional_refund_minor: 0 }),
      point({ month: '2026-10', regular_expense_minor: 10000, exceptional_expense_minor: 5000, regular_refund_minor: 2000, exceptional_refund_minor: 0 }),
    ],
    categories: [
      { id: 'food', name: 'Food', months: [
        point({ month: '2026-09', regular_expense_minor: 4000, exceptional_expense_minor: 0, regular_refund_minor: 0, exceptional_refund_minor: 0 }),
        point({ month: '2026-10', regular_expense_minor: 10000, exceptional_expense_minor: 0, regular_refund_minor: 0, exceptional_refund_minor: 0 }),
      ] },
      { id: 'travel', name: 'Travel', months: [
        point({ month: '2026-09', regular_expense_minor: 0, exceptional_expense_minor: 6000, regular_refund_minor: 0, exceptional_refund_minor: 0 }),
        point({ month: '2026-10', regular_expense_minor: 0, exceptional_expense_minor: 5000, regular_refund_minor: 0, exceptional_refund_minor: 0 }),
      ] },
      { id: 'gear', name: 'Gear', months: [
        point({ month: '2026-09', regular_expense_minor: 0, exceptional_expense_minor: 0, regular_refund_minor: 0, exceptional_refund_minor: 0 }),
        point({ month: '2026-10', regular_expense_minor: 0, exceptional_expense_minor: 0, regular_refund_minor: 2000, exceptional_refund_minor: 0 }),
      ] },
    ],
    warnings: [],
  };

  it('formats percentages accurately and generates finite donut geometry including 100% single slices', () => {
    expect(formatPercent(1000, 1000)).toBe('100%');
    expect(formatPercent(9000, 13500)).toBe('66.7%');
    expect(formatPercent(1, 5000)).toBe('<0.1%');
    expect(formatPercent(0, 1000)).toBe('0%');

    const fullRing = donutSlicePath(140, 140, 114, 68, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2);
    expect(fullRing).toContain('M 140 26');
    expect(fullRing).toContain('M 140 72');
    expect(fullRing).not.toContain('NaN');

    const quarter = donutSlicePath(140, 140, 114, 68, -Math.PI / 2, 0);
    expect(quarter.length).toBeGreaterThan(20);
    expect(quarter).not.toContain('NaN');
    expect(donutSlicePath(140, 140, 114, 68, 0, 0)).toBe('');
  });

  it('builds per-month slices sorted largest-first, preserves category colors, and separates net refunds', () => {
    const ranked = [multiMonthReport.categories[0], multiMonthReport.categories[1], multiMonthReport.categories[2]];
    const pies = buildMonthlyPies(multiMonthReport, ranked, defaultFilters);
    expect(pies).toHaveLength(2);
    // September: Travel ($60, 60%) > Food ($40, 40%) while keeping Travel's ranked color (index 1).
    expect(pies[0].slices.map(s => [s.categoryId, s.percentLabel, s.color])).toEqual([
      ['travel', '60.0%', categoryColor(1)],
      ['food', '40.0%', categoryColor(0)],
    ]);
    // October: Food ($100, 66.7%), Travel ($50, 33.3%); Gear (-$20) separated into net credits.
    expect(pies[1].positiveTotalMinor).toBe(15000);
    expect(pies[1].negativeTotalMinor).toBe(-2000);
    expect(pies[1].netSpendingMinor).toBe(13000);
    expect(pies[1].slices.map(s => [s.categoryId, s.percentLabel])).toEqual([
      ['food', '66.7%'],
      ['travel', '33.3%'],
    ]);
    expect(pies[1].negativeCategories).toEqual([
      { categoryId: 'gear', label: 'Gear', color: categoryColor(2), amountMinor: -2000 },
    ]);
    // Disabling both spending toggles clears slices cleanly.
    const disabled = buildMonthlyPies(multiMonthReport, ranked, { ...defaultFilters, regular: false, exceptional: false });
    expect(disabled.every(p => p.slices.length === 0 && p.netSpendingMinor === 0)).toBe(true);
  });
});
