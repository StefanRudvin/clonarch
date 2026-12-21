// @vitest-environment jsdom
import React, { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import SpendingBreakdown from './SpendingBreakdown';
import InsightsView, { type InsightsSubTab } from './InsightsView';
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

const sampleCategories = [
  { id: 'food', name: 'Food' },
  { id: 'travel', name: 'Travel' },
  { id: 'gear', name: 'Gear' },
];

const mockItemsForPath = (path: string) => {
  const url = new URL(path, 'http://localhost');
  const categoryId = url.searchParams.get('category_id');
  const month = url.searchParams.get('month');
  if (categoryId === 'travel') {
    return {
      items: [
        {
          id: `tx-travel-${month}`,
          description: `Flight (${month})`,
          merchant: 'Airline Co',
          account_name: 'Travel Card',
          purchase_date: `${month}-14`,
          amount_minor: -5000,
          contribution_minor: 5000,
          kind: 'expense',
          spend_type: 'exceptional',
        },
      ],
      total: 1,
      total_contribution_minor: 5000,
    };
  }
  return {
    items: [
      {
        id: `tx-food-${month}`,
        description: `Synthetic market (${month})`,
        merchant: 'Corner Market',
        account_name: 'Chase Card',
        purchase_date: `${month}-12`,
        amount_minor: -10000,
        contribution_minor: 10000,
        kind: 'expense',
        spend_type: 'regular',
      },
    ],
    total: 1,
    total_contribution_minor: 10000,
  };
};

describe('SpendingBreakdown tab', () => {
  it('switches months and layouts, updates center readout on hover, and opens transactions from slices and rows', async () => {
    const load = vi.fn().mockImplementation((path: string) =>
      Promise.resolve({
        data: path.includes('/items?') ? mockItemsForPath(path) : multiMonthReport,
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
    await within(dialog).findByText('Airline Co');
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

  it('opens the exact drill-down when clicking every positive SVG pie slice in By month view', async () => {
    const load = vi.fn().mockImplementation((path: string) =>
      Promise.resolve({ data: path.includes('/items?') ? mockItemsForPath(path) : multiMonthReport }),
    );
    render(<SpendingBreakdown month="2026-10" basis="normalized" revision={0} load={load} />);
    await screen.findByRole('heading', { name: 'Monthly spending breakdown' });

    const octPie = screen.getByRole('img', { name: 'Oct 26 spending breakdown by category' });

    // Click Food slice (66.7%)
    fireEvent.click(octPie.querySelector('path[aria-label*="Food"]')!);
    let dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('Corner Market');
    expect(within(dialog).getByText('66.7% of Oct 26 spending')).toBeTruthy();
    expect(load.mock.calls.at(-1)?.[0]).toContain('month=2026-10&category_id=food&basis=normalized');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close transaction details' }));

    // Click Travel slice (33.3%)
    fireEvent.click(octPie.querySelector('path[aria-label*="Travel"]')!);
    dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('Airline Co');
    expect(within(dialog).getByText('33.3% of Oct 26 spending')).toBeTruthy();
    expect(load.mock.calls.at(-1)?.[0]).toContain('month=2026-10&category_id=travel&basis=normalized');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close transaction details' }));
  });

  it('opens matching drill-down when clicking ranked category rows beside the pie chart', async () => {
    const load = vi.fn().mockImplementation((path: string) =>
      Promise.resolve({ data: path.includes('/items?') ? mockItemsForPath(path) : multiMonthReport }),
    );
    render(<SpendingBreakdown month="2026-10" basis="actual" revision={0} load={load} />);
    await screen.findByRole('heading', { name: 'Monthly spending breakdown' });

    const rowsList = screen.getByRole('list', { name: 'Oct 26 spending categories' });
    fireEvent.click(within(rowsList).getByRole('button', { name: /Travel.*33\.3%.*\$50\.00/i }));
    let dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('Airline Co');
    expect(within(dialog).getByText('33.3% of Oct 26 spending')).toBeTruthy();
    expect(load.mock.calls.at(-1)?.[0]).toContain('month=2026-10&category_id=travel&basis=actual');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close transaction details' }));

    fireEvent.click(within(rowsList).getByRole('button', { name: /Food.*66\.7%.*\$100\.00/i }));
    dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('Corner Market');
    expect(within(dialog).getByText('66.7% of Oct 26 spending')).toBeTruthy();
    expect(load.mock.calls.at(-1)?.[0]).toContain('month=2026-10&category_id=food&basis=actual');
  });

  it('clicks slices and rows across multiple month cards in All months grid view', async () => {
    const load = vi.fn().mockImplementation((path: string) =>
      Promise.resolve({ data: path.includes('/items?') ? mockItemsForPath(path) : multiMonthReport }),
    );
    render(<SpendingBreakdown month="2026-10" basis="actual" revision={0} load={load} />);
    await screen.findByRole('heading', { name: 'Monthly spending breakdown' });

    const layoutToggle = screen.getByRole('group', { name: 'Pie chart layout' });
    fireEvent.click(within(layoutToggle).getByRole('button', { name: 'All months' }));

    const sepCard = screen.getByLabelText('Sep 26 spending pie chart');
    const octCard = screen.getByLabelText('Oct 26 spending pie chart');

    // Click Sep 26 Travel SVG slice
    fireEvent.click(within(sepCard).getByRole('img').querySelector('path[aria-label*="Travel"]')!);
    let dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('Airline Co');
    expect(within(dialog).getByText('60.0% of Sep 26 spending')).toBeTruthy();
    expect(load.mock.calls.at(-1)?.[0]).toContain('month=2026-09&category_id=travel');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close transaction details' }));

    // Click Oct 26 Food SVG slice
    fireEvent.click(within(octCard).getByRole('img').querySelector('path[aria-label*="Food"]')!);
    dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('Corner Market');
    expect(within(dialog).getByText('66.7% of Oct 26 spending')).toBeTruthy();
    expect(load.mock.calls.at(-1)?.[0]).toContain('month=2026-10&category_id=food');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close transaction details' }));

    // Click Sep 26 Food card row
    fireEvent.click(within(sepCard.querySelector('.pie-card-list') as HTMLElement).getByRole('button', { name: /Food/ }));
    dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('Corner Market');
    expect(within(dialog).getByText('40.0% of Sep 26 spending')).toBeTruthy();
    expect(load.mock.calls.at(-1)?.[0]).toContain('month=2026-09&category_id=food');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close transaction details' }));
  });

  it('activates pie slices with both Enter and Space keys for keyboard accessibility', async () => {
    const load = vi.fn().mockImplementation((path: string) =>
      Promise.resolve({ data: path.includes('/items?') ? mockItemsForPath(path) : multiMonthReport }),
    );
    render(<SpendingBreakdown month="2026-10" basis="actual" revision={0} load={load} />);
    await screen.findByRole('heading', { name: 'Monthly spending breakdown' });

    const octPie = screen.getByRole('img', { name: 'Oct 26 spending breakdown by category' });
    const foodSlice = octPie.querySelector('path[aria-label*="Food"]')!;
    const travelSlice = octPie.querySelector('path[aria-label*="Travel"]')!;

    // Enter key on Food slice
    fireEvent.keyDown(foodSlice, { key: 'Enter' });
    let dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('Corner Market');
    expect(load.mock.calls.at(-1)?.[0]).toContain('category_id=food');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close transaction details' }));

    // Space key on Travel slice
    fireEvent.keyDown(travelSlice, { key: ' ' });
    dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('Airline Co');
    expect(load.mock.calls.at(-1)?.[0]).toContain('category_id=travel');
  });

  it('handles a single-category 100% full donut ring click and shows 100% share pill', async () => {
    const singleCategoryReport: TrendReport = {
      currency: 'USD',
      timezone: 'America/New_York',
      basis: 'actual',
      start_month: '2026-10',
      end_month: '2026-10',
      months: [
        point({ month: '2026-10', regular_expense_minor: 12000, exceptional_expense_minor: 0, regular_refund_minor: 0, exceptional_refund_minor: 0 }),
      ],
      categories: [
        {
          id: 'food',
          name: 'Food',
          months: [
            point({ month: '2026-10', regular_expense_minor: 12000, exceptional_expense_minor: 0, regular_refund_minor: 0, exceptional_refund_minor: 0 }),
          ],
        },
      ],
      warnings: [],
    };
    const load = vi.fn().mockImplementation((path: string) =>
      Promise.resolve({ data: path.includes('/items?') ? mockItemsForPath(path) : singleCategoryReport }),
    );

    render(<SpendingBreakdown month="2026-10" basis="actual" revision={0} load={load} />);
    await screen.findByRole('heading', { name: 'Monthly spending breakdown' });

    const octPie = screen.getByRole('img', { name: 'Oct 26 spending breakdown by category' });
    const fullSlice = octPie.querySelector('path[aria-label*="Food"]')!;
    expect(fullSlice.getAttribute('aria-label')).toContain('100%');

    fireEvent.click(fullSlice);
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('Corner Market');
    expect(within(dialog).getByText('100% of Oct 26 spending')).toBeTruthy();
    expect(load.mock.calls.at(-1)?.[0]).toContain('month=2026-10&category_id=food');
  });

  it('recalculates pie slice shares and propagates filter flags when Exceptional or Refunds are toggled off', async () => {
    const load = vi.fn().mockImplementation((path: string) =>
      Promise.resolve({ data: path.includes('/items?') ? mockItemsForPath(path) : multiMonthReport }),
    );
    render(<SpendingBreakdown month="2026-10" basis="actual" revision={0} load={load} />);
    await screen.findByRole('heading', { name: 'Monthly spending breakdown' });

    const filterGroup = screen.getByRole('group', { name: 'Spending breakdown filters' });

    // Disable Exceptional: Travel ($50 exceptional) disappears, Food becomes 100%.
    fireEvent.click(within(filterGroup).getByRole('button', { name: /Exceptional/ }));
    const octPie = screen.getByRole('img', { name: 'Oct 26 spending breakdown by category' });
    expect(octPie.querySelector('path[aria-label*="Travel"]')).toBeNull();
    const foodSlice = octPie.querySelector('path[aria-label*="Food"]')!;
    expect(foodSlice.getAttribute('aria-label')).toContain('100%');

    // Disable Refunds as well: Gear net credit disappears; clicking Food slice passes exceptional=false&refunds=false.
    fireEvent.click(within(filterGroup).getByRole('button', { name: /Refunds/ }));
    expect(screen.queryByRole('button', { name: /Gear.*Net credit/i })).toBeNull();

    fireEvent.click(foodSlice);
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('Corner Market');
    expect(within(dialog).getByText('100% of Oct 26 spending')).toBeTruthy();
    expect(load.mock.calls.at(-1)?.[0]).toContain('regular=true&exceptional=false&refunds=false');
  });

  it('supports inline category and spend-type editing inside drill-down opened from a pie slice', async () => {
    let itemsFetchCount = 0;
    const load = vi.fn().mockImplementation((path: string) => {
      if (path.includes('/items?')) {
        itemsFetchCount += 1;
        if (itemsFetchCount === 1) {
          return Promise.resolve({
            data: {
              items: [
                {
                  id: 'tx-edit-1',
                  description: 'Corner Market',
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
            },
          });
        }
        if (itemsFetchCount === 2) {
          return Promise.resolve({
            data: {
              items: [
                {
                  id: 'tx-edit-1',
                  description: 'Corner Market',
                  merchant: 'Corner Market',
                  account_name: 'Chase Card',
                  purchase_date: '2026-10-12',
                  amount_minor: -10000,
                  contribution_minor: 10000,
                  kind: 'expense',
                  spend_type: 'exceptional',
                },
              ],
              total: 1,
              total_contribution_minor: 10000,
            },
          });
        }
        return Promise.resolve({
          data: { items: [], total: 0, total_contribution_minor: 0 },
        });
      }
      return Promise.resolve({ data: multiMonthReport });
    });
    const onUpdateItem = vi.fn().mockResolvedValue(undefined);

    render(
      <SpendingBreakdown
        month="2026-10"
        basis="actual"
        revision={0}
        load={load}
        categories={sampleCategories}
        onUpdateItem={onUpdateItem}
      />,
    );
    await screen.findByRole('heading', { name: 'Monthly spending breakdown' });

    // Open drill-down by clicking Food slice in the SVG pie chart
    const octPie = screen.getByRole('img', { name: 'Oct 26 spending breakdown by category' });
    fireEvent.click(octPie.querySelector('path[aria-label*="Food"]')!);
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('Corner Market');

    // Toggle Regular -> Exceptional inside drill-down
    const typeBtn = within(dialog).getByRole('button', { name: /regular spend type for Corner Market/i });
    fireEvent.click(typeBtn);
    await waitFor(() => expect(onUpdateItem).toHaveBeenCalledWith('tx-edit-1', { spend_type: 'exceptional' }));
    await within(dialog).findByRole('button', { name: /exceptional spend type for Corner Market/i });

    // Reassign category from Food -> Travel inside drill-down
    const categorySelect = within(dialog).getByLabelText('Category for Corner Market') as HTMLSelectElement;
    expect(categorySelect.value).toBe('food');
    fireEvent.change(categorySelect, { target: { value: 'travel' } });
    await waitFor(() => expect(onUpdateItem).toHaveBeenCalledWith('tx-edit-1', { category_id: 'travel' }));

    // Dialog refreshes and reflects item moved out of Food
    await within(dialog).findByText(/No matching transactions/);
    expect(itemsFetchCount).toBe(3);
  });
});

describe('InsightsView unified workspace', () => {
  function InsightsHarness({
    load,
    onUpdateItem,
  }: {
    load: (path: string, options?: RequestInit) => Promise<any>;
    onUpdateItem: (itemId: string, patch: { category_id?: string | null; spend_type?: 'regular' | 'exceptional' }) => Promise<void>;
  }) {
    const [subTab, setSubTab] = useState<InsightsSubTab>('breakdown');
    return (
      <InsightsView
        month="2026-10"
        basis="actual"
        revision={0}
        load={load}
        categories={sampleCategories}
        onUpdateItem={onUpdateItem}
        subTab={subTab}
        onSubTabChange={setSubTab}
      />
    );
  }

  it('switches between Breakdown and Trends, opens pie slice drill-down, and toggles Regular vs. Exceptional in Trends', async () => {
    const load = vi.fn().mockImplementation((path: string) =>
      Promise.resolve({ data: path.includes('/items?') ? mockItemsForPath(path) : multiMonthReport }),
    );
    const onUpdateItem = vi.fn().mockResolvedValue(undefined);

    render(<InsightsHarness load={load} onUpdateItem={onUpdateItem} />);

    // Starts in Breakdown sub-view
    await screen.findByRole('heading', { name: 'Monthly spending breakdown' });
    const nav = screen.getByRole('group', { name: 'Insights view' });
    expect(within(nav).getByRole('button', { name: 'Breakdown' }).getAttribute('aria-pressed')).toBe('true');

    // Click Food slice in Breakdown
    const octPie = screen.getByRole('img', { name: 'Oct 26 spending breakdown by category' });
    fireEvent.click(octPie.querySelector('path[aria-label*="Food"]')!);
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('Corner Market');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close transaction details' }));

    // Switch to Trends sub-view
    fireEvent.click(within(nav).getByRole('button', { name: 'Trends' }));
    await screen.findByRole('heading', { name: 'Monthly activity by category' });
    expect(within(nav).getByRole('button', { name: 'Trends' }).getAttribute('aria-pressed')).toBe('true');

    // Default main chart mode is By category with clickable Food/Travel segments
    const modeToggle = screen.getByRole('group', { name: 'Main chart breakdown mode' });
    expect(within(modeToggle).getByRole('button', { name: 'By category' }).getAttribute('aria-pressed')).toBe('true');
    const mainChart = screen.getByRole('img', { name: 'Income, spending and selected movements by month' });
    expect(mainChart.querySelector('rect[aria-label*="Food"]')).toBeTruthy();

    // Switch to Regular vs. Exceptional mode
    fireEvent.click(within(modeToggle).getByRole('button', { name: 'Regular vs. Exceptional' }));
    expect(within(modeToggle).getByRole('button', { name: 'Regular vs. Exceptional' }).getAttribute('aria-pressed')).toBe('true');
    const splitChart = screen.getByRole('img', { name: 'Income, spending and selected movements by month' });
    expect(splitChart.querySelector('rect[aria-label*="Regular spending"]')).toBeTruthy();
    expect(splitChart.querySelector('rect[aria-label*="Exceptional spending"]')).toBeTruthy();
    expect(splitChart.querySelector('rect[aria-label*="Food"]')).toBeNull();

    // Switch back to By category mode
    fireEvent.click(within(modeToggle).getByRole('button', { name: 'By category' }));
    expect(screen.getByRole('img', { name: 'Income, spending and selected movements by month' }).querySelector('rect[aria-label*="Food"]')).toBeTruthy();
  });
});
