// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import SpendingBreakdown from './SpendingBreakdown';
import { type TrendPoint, type TrendReport } from './trends';

afterEach(cleanup);

const point = (overrides: Partial<TrendPoint> = {}): TrendPoint => ({
  month: '2026-10',
  record_count: 5,
  regular_expense_minor: 10000,
  exceptional_expense_minor: 5000,
  regular_refund_minor: 1000,
  exceptional_refund_minor: 500,
  income_minor: 25000,
  interest_minor: 200,
  transfer_in_minor: 99000,
  transfer_out_minor: 99000,
  ...overrides,
});

const multiMonthReport: TrendReport = {
  currency: 'USD',
  timezone: 'America/New_York',
  basis: 'actual',
  start_month: '2026-09',
  end_month: '2026-10',
  months: [
    point({ month: '2026-09', regular_expense_minor: 4000, exceptional_expense_minor: 6000, regular_refund_minor: 0, exceptional_refund_minor: 0 }),
    point({ month: '2026-10', regular_expense_minor: 10000, exceptional_expense_minor: 5000, regular_refund_minor: 2000, exceptional_refund_minor: 0 }),
  ],
  categories: [
    {
      id: 'food',
      name: 'Food',
      months: [
        point({ month: '2026-09', regular_expense_minor: 4000, exceptional_expense_minor: 0, regular_refund_minor: 0, exceptional_refund_minor: 0 }),
        point({ month: '2026-10', regular_expense_minor: 10000, exceptional_expense_minor: 0, regular_refund_minor: 0, exceptional_refund_minor: 0 }),
      ],
    },
    {
      id: 'travel',
      name: 'Travel',
      months: [
        point({ month: '2026-09', regular_expense_minor: 0, exceptional_expense_minor: 6000, regular_refund_minor: 0, exceptional_refund_minor: 0 }),
        point({ month: '2026-10', regular_expense_minor: 0, exceptional_expense_minor: 5000, regular_refund_minor: 0, exceptional_refund_minor: 0 }),
      ],
    },
    {
      id: 'gear',
      name: 'Gear',
      months: [
        point({ month: '2026-09', regular_expense_minor: 0, exceptional_expense_minor: 0, regular_refund_minor: 0, exceptional_refund_minor: 0 }),
        point({ month: '2026-10', regular_expense_minor: 0, exceptional_expense_minor: 0, regular_refund_minor: 2000, exceptional_refund_minor: 0 }),
      ],
    },
  ],
  warnings: [],
};

describe('SpendingBreakdown tab', () => {
  it('switches months and layouts, updates center readout on hover, and opens transactions from slices and rows', async () => {
    const load = vi.fn().mockImplementation((path: string) =>
      Promise.resolve({
        data: path.includes('/items?')
          ? {
              items: [
                {
                  id: 'tx-1',
                  description: 'Synthetic market',
                  merchant: 'Corner Market',
                  account_name: 'Chase Card',
                  purchase_date: '2026-10-12',
                  amount_minor: -10000,
                  contribution_minor: 10000,
                  kind: 'expense',
                  spend_type: 'regular',
                },
              ],
              total: 1,
              total_contribution_minor: 10000,
            }
          : multiMonthReport,
      }),
    );

    const { container } = render(<SpendingBreakdown month="2026-10" basis="actual" revision={0} load={load} />);
    await screen.findByRole('heading', { name: 'Monthly spending breakdown' });
    expect(load.mock.calls[0][0]).toBe('/reports/trends?end_month=2026-10&months=6&basis=actual');

    // Defaults to latest month (Oct 26) with Food 66.7% and Travel 33.3% plus Gear net credit.
    const octPie = screen.getByRole('img', { name: 'Oct 26 spending breakdown by category' });
    const foodSlice = octPie.querySelector('path[aria-label*="Food"]')!;
    expect(foodSlice.getAttribute('aria-label')).toContain('66.7%');

    // Hovering a slice updates the live center readout with category, amount, and percentage.
    fireEvent.mouseEnter(foodSlice);
    expect(container.querySelector('.pie-center')?.textContent).toContain('Food');
    expect(container.querySelector('.pie-center')?.textContent).toContain('$100.00');
    expect(container.querySelector('.pie-center')?.textContent).toContain('66.7%');
    fireEvent.mouseLeave(foodSlice);

    // Clicking the pie slice opens TrendItemsDialog with share pill and exact API query.
    fireEvent.click(foodSlice);
    let dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('Corner Market');
    expect(within(dialog).getByText('66.7% of Oct 26 spending')).toBeTruthy();
    expect(load.mock.calls.at(-1)?.[0]).toContain(
      'month=2026-10&category_id=food&basis=actual&regular=true&exceptional=true&refunds=true',
    );
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close transaction details' }));
    expect(screen.queryByRole('dialog')).toBeNull();

    // Clicking a net credit item also opens TrendItemsDialog for that refund category.
    const gearCreditBtn = screen.getByRole('button', { name: /Gear.*Net credit.*-\$20\.00/i });
    fireEvent.click(gearCreditBtn);
    dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('Corner Market');
    expect(load.mock.calls.at(-1)?.[0]).toContain('month=2026-10&category_id=gear');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close transaction details' }));

    // Switching selected month pill to Sep 26 updates the donut chart & percentages.
    const monthPicker = screen.getByRole('group', { name: 'Choose a month to inspect' });
    fireEvent.click(within(monthPicker).getByRole('button', { name: /Sep 26/ }));
    const sepPie = screen.getByRole('img', { name: 'Sep 26 spending breakdown by category' });
    const sepTravelSlice = sepPie.querySelector('path[aria-label*="Travel"]')!;
    expect(sepTravelSlice.getAttribute('aria-label')).toContain('60.0%');

    // Keyboard activation on a pie slice opens drill-down for Sep 26 Travel.
    fireEvent.keyDown(sepTravelSlice, { key: 'Enter' });
    dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('Corner Market');
    expect(load.mock.calls.at(-1)?.[0]).toContain('month=2026-09&category_id=travel');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close transaction details' }));

    // Switching to All months shows both monthly pie cards side-by-side.
    const layoutToggle = screen.getByRole('group', { name: 'Pie chart layout' });
    fireEvent.click(within(layoutToggle).getByRole('button', { name: 'All months' }));
    const sepCard = screen.getByLabelText('Sep 26 spending pie chart');
    const octCard = screen.getByLabelText('Oct 26 spending pie chart');
    expect(within(sepCard).getByRole('img', { name: 'Sep 26 spending breakdown by category' })).toBeTruthy();
    expect(within(octCard).getByRole('img', { name: 'Oct 26 spending breakdown by category' })).toBeTruthy();

    // Hovering Food in Oct 26 highlights Food across ALL month cards simultaneously.
    const octFoodSlice = within(octCard).getByRole('img').querySelector('path[aria-label*="Food"]')!;
    fireEvent.mouseEnter(octFoodSlice);
    expect(octCard.querySelector('.pie-center')?.textContent).toContain('Food');
    expect(octCard.querySelector('.pie-center')?.textContent).toContain('$100.00');
    expect(octCard.querySelector('.pie-center')?.textContent).toContain('66.7%');
    expect(sepCard.querySelector('.pie-center')?.textContent).toContain('Food');
    expect(sepCard.querySelector('.pie-center')?.textContent).toContain('$40.00');
    expect(sepCard.querySelector('.pie-center')?.textContent).toContain('40.0%');
    expect(sepCard.querySelector('.pie-slice-group.is-active path')?.getAttribute('aria-label')).toContain('Food');
    expect(sepCard.querySelector('.pie-slice-group.is-dimmed path')?.getAttribute('aria-label')).toContain('Travel');
    expect(within(sepCard.querySelector('.pie-card-list') as HTMLElement).getByRole('button', { name: /Food/ }).className).toContain('is-active');
    fireEvent.mouseLeave(octFoodSlice);

    // Hovering Gear (net credit in Oct 26, $0 in Sep 26) shows Net credit in Oct 26 and $0.00 / 0% in Sep 26.
    const octGearRow = within(octCard).getByRole('button', { name: /Gear/ });
    fireEvent.mouseEnter(octGearRow);
    expect(octCard.querySelector('.pie-center')?.textContent).toContain('Gear');
    expect(octCard.querySelector('.pie-center')?.textContent).toContain('-$20.00');
    expect(octCard.querySelector('.pie-center')?.textContent).toContain('Net credit');
    expect(sepCard.querySelector('.pie-center')?.textContent).toContain('Gear');
    expect(sepCard.querySelector('.pie-center')?.textContent).toContain('$0.00');
    expect(sepCard.querySelector('.pie-center')?.textContent).toContain('0%');
    fireEvent.mouseLeave(octGearRow);

    // Clicking Details on Oct 26 card focuses back to By month on Oct 26.
    fireEvent.click(within(octCard).getByRole('button', { name: 'Details' }));
    expect(screen.getByRole('img', { name: 'Oct 26 spending breakdown by category' })).toBeTruthy();
    expect(screen.queryByRole('img', { name: 'Sep 26 spending breakdown by category' })).toBeNull();
  });

  it('supports time range switching, spending filters, and error recovery', async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error('Breakdown offline')).mockResolvedValue({ data: multiMonthReport });
    render(<SpendingBreakdown month="2026-10" basis="normalized" revision={0} load={load} />);

    expect((await screen.findByRole('alert')).textContent).toContain('Breakdown offline');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByRole('heading', { name: 'Monthly spending breakdown' });

    // Turning off Regular and Exceptional displays a clean prompt instead of empty charts.
    const filterGroup = screen.getByRole('group', { name: 'Spending breakdown filters' });
    fireEvent.click(within(filterGroup).getByRole('button', { name: /Regular/ }));
    fireEvent.click(within(filterGroup).getByRole('button', { name: /Exceptional/ }));
    expect(screen.getByText('Enable Regular or Exceptional spending above to view monthly spending percentages.')).toBeTruthy();

    // Switching range reloads with months=12.
    fireEvent.click(screen.getByRole('button', { name: '12 months' }));
    await waitFor(() =>
      expect(load.mock.calls.at(-1)?.[0]).toBe('/reports/trends?end_month=2026-10&months=12&basis=normalized'),
    );
  });
});
