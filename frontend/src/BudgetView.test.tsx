// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import BudgetView, {
  OverviewBudgetPulse,
  computeBudgetPaceStatus,
  formatMinorToBudgetInput,
  parseBudgetDollarsToMinor,
} from './BudgetView';
import type { BudgetReport, BudgetSpotlightItem, CategoryBudgetItem } from './types';

afterEach(cleanup);

const baseItem = (overrides: Partial<BudgetSpotlightItem> = {}): BudgetSpotlightItem => ({
  id: 'tx-1',
  account_id: 'acc-1',
  account_name: 'Chase Card 1',
  amount_minor: -32000,
  contribution_minor: 32000,
  currency: 'USD',
  purchase_date: '2026-12-14',
  posted_date: '2026-12-15',
  date_provenance: 'purchase_date',
  description: 'STEAKHOUSE DINNER',
  merchant: 'Steakhouse Dinner',
  kind: 'expense',
  category_id: 'cat-dining',
  category: 'Dining',
  spend_type: 'regular',
  event: null,
  source: 'manual',
  recurring_id: null,
  can_delete: true,
  allocation: null,
  ...overrides,
});

const sampleBudgets: CategoryBudgetItem[] = [
  { category_id: 'cat-dining', category_name: 'Dining', is_essential: false, monthly_budget_minor: 50000 },
  { category_id: 'cat-groc', category_name: 'Groceries', is_essential: true, monthly_budget_minor: 80000 },
  { category_id: 'cat-shop', category_name: 'Shopping', is_essential: false, monthly_budget_minor: 30000 },
  { category_id: 'cat-subs', category_name: 'Subscriptions', is_essential: false, monthly_budget_minor: null },
];

function buildSampleReport(overrides: Partial<BudgetReport> = {}): BudgetReport {
  return {
    month: '2026-12',
    currency: 'USD',
    timezone: 'America/New_York',
    basis: 'actual',
    pace: {
      state: 'current',
      day_of_month: 15,
      days_in_month: 31,
      elapsed_ratio_bps: 4838,
    },
    summary: {
      has_budgets: true,
      budgeted_count: 3,
      total_budget_minor: 160000,
      total_budgeted_spent_minor: 94000,
      non_essential_budget_minor: 80000,
      non_essential_budgeted_spent_minor: 54000,
      non_essential_unbudgeted_spent_minor: 9500,
      non_essential_total_spent_minor: 63500,
      non_essential_3mo_avg_minor: 50000,
      essential_budget_minor: 80000,
      essential_budgeted_spent_minor: 40000,
      essential_unbudgeted_spent_minor: 0,
      essential_total_spent_minor: 40000,
      uncategorized_regular_spent_minor: 4500,
      regular_total_spent_minor: 103500,
      exceptional_total_spent_minor: 115000,
      overall_total_spent_minor: 218500,
    },
    categories: [
      {
        category_id: 'cat-dining',
        category_name: 'Dining',
        is_essential: false,
        monthly_budget_minor: 50000,
        regular_spent_minor: 57000, // Over budget ($70 over)!
        exceptional_spent_minor: 0,
        prior_3mo_regular_avg_minor: 48500,
        tx_count: 4,
      },
      {
        category_id: 'cat-shop',
        category_name: 'Shopping',
        is_essential: false,
        monthly_budget_minor: 30000,
        regular_spent_minor: -3000, // Net refund!
        exceptional_spent_minor: 115000,
        prior_3mo_regular_avg_minor: 25000,
        tx_count: 2,
      },
      {
        category_id: 'cat-groc',
        category_name: 'Groceries',
        is_essential: true,
        monthly_budget_minor: 80000,
        regular_spent_minor: 40000,
        exceptional_spent_minor: 0,
        prior_3mo_regular_avg_minor: 76000,
        tx_count: 5,
      },
      {
        category_id: 'cat-subs',
        category_name: 'Subscriptions',
        is_essential: false,
        monthly_budget_minor: null,
        regular_spent_minor: 5000,
        exceptional_spent_minor: 0,
        prior_3mo_regular_avg_minor: 5000,
        tx_count: 2,
      },
      {
        category_id: 'uncategorized',
        category_name: 'Uncategorized',
        is_essential: false,
        monthly_budget_minor: null,
        regular_spent_minor: 4500,
        exceptional_spent_minor: 0,
        prior_3mo_regular_avg_minor: 0,
        tx_count: 1,
      },
    ],
    exceptional_items: [
      baseItem({
        id: 'tx-exc-1',
        description: 'MICRO CENTER LAPTOP',
        merchant: 'Micro Center',
        amount_minor: -115000,
        contribution_minor: 115000,
        category_id: 'cat-shop',
        category: 'Shopping',
        spend_type: 'exceptional',
      }),
    ],
    large_regular_items: [
      baseItem({
        id: 'tx-big-1',
        description: 'ANNIVERSARY STEAKHOUSE',
        merchant: 'Anniversary Steakhouse',
        amount_minor: -32000,
        contribution_minor: 32000,
        category_id: 'cat-dining',
        category: 'Dining',
        spend_type: 'regular',
      }),
    ],
    ...overrides,
  };
}

describe('Budget math & pace helpers', () => {
  it('parses and formats USD preset amounts using integer cents only', () => {
    expect(parseBudgetDollarsToMinor('')).toBeNull();
    expect(parseBudgetDollarsToMinor('   ')).toBeNull();
    expect(parseBudgetDollarsToMinor('500')).toBe(50000);
    expect(parseBudgetDollarsToMinor('$1,250.75')).toBe(125075);
    expect(parseBudgetDollarsToMinor('0.01')).toBe(1);

    expect(() => parseBudgetDollarsToMinor('0')).toThrow(/between \$0\.01/i);
    expect(() => parseBudgetDollarsToMinor('-50')).toThrow(/positive USD amount/i);
    expect(() => parseBudgetDollarsToMinor('12.345')).toThrow(/two decimal places/i);
    expect(() => parseBudgetDollarsToMinor('abc')).toThrow(/positive USD amount/i);

    expect(formatMinorToBudgetInput(null)).toBe('');
    expect(formatMinorToBudgetInput(50000)).toBe('500');
    expect(formatMinorToBudgetInput(12345)).toBe('123.45');
  });

  it('computes calendar pace status across current, past, and over-budget states', () => {
    const midMonth = { state: 'current' as const, day_of_month: 15, days_in_month: 30, elapsed_ratio_bps: 5000 };
    expect(computeBudgetPaceStatus(45000, 100000, midMonth)).toEqual({ tone: 'good', label: 'On pace' });
    expect(computeBudgetPaceStatus(54000, 100000, midMonth)).toEqual({ tone: 'good', label: 'On pace' });
    expect(computeBudgetPaceStatus(62000, 100000, midMonth)).toEqual({ tone: 'warn', label: 'Watch pace' });
    expect(computeBudgetPaceStatus(100100, 100000, midMonth)).toEqual({ tone: 'over', label: 'Over budget' });

    const pastMonth = { state: 'past' as const, day_of_month: 30, days_in_month: 30, elapsed_ratio_bps: 10000 };
    expect(computeBudgetPaceStatus(99000, 100000, pastMonth)).toEqual({ tone: 'good', label: 'Under budget' });
    expect(computeBudgetPaceStatus(105000, 100000, pastMonth)).toEqual({ tone: 'over', label: 'Over budget' });
  });
});

describe('OverviewBudgetPulse', () => {
  it('shows setup CTA when no presets exist and pulse summary when presets are configured', async () => {
    const unconfiguredReport = buildSampleReport({
      summary: {
        ...buildSampleReport().summary,
        has_budgets: false,
        budgeted_count: 0,
        total_budget_minor: 0,
      },
    });
    const onNavigate = vi.fn();

    const { rerender } = render(
      <OverviewBudgetPulse
        month="2026-12"
        basis="actual"
        revision={1}
        load={async () => ({ data: unconfiguredReport })}
        onNavigateBudget={onNavigate}
      />,
    );

    const setupBtn = await screen.findByRole('button', { name: 'Set up budgets →' });
    expect(screen.getByText('$635.00')).toBeTruthy();
    fireEvent.click(setupBtn);
    expect(onNavigate).toHaveBeenCalledWith({ openEditor: true });

    rerender(
      <OverviewBudgetPulse
        month="2026-12"
        basis="actual"
        revision={2}
        load={async () => ({ data: buildSampleReport() })}
        onNavigateBudget={onNavigate}
      />,
    );

    await screen.findByText('Watch pace');
    expect(screen.getByText('$660.00 left of $1,600.00 budgeted')).toBeTruthy();
    expect(screen.getByText(/1 exceptional/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Open budget →' }));
    expect(onNavigate).toHaveBeenCalledWith();
  });
});

describe('BudgetView & BudgetEditorModal', () => {
  const categories = [
    { id: 'cat-dining', name: 'Dining' },
    { id: 'cat-groc', name: 'Groceries' },
    { id: 'cat-shop', name: 'Shopping' },
    { id: 'cat-subs', name: 'Subscriptions' },
  ];
  const categoryColors = new Map(categories.map(c => [c.id, '#1d754e']));

  it('renders pace hero, non-essential summary, category bars, drill-down dialog, and 1-tap Mark exceptional', async () => {
    const onUpdateTx = vi.fn().mockResolvedValue(undefined);
    const onUpdateItemById = vi.fn().mockResolvedValue(undefined);
    const load = vi.fn(async (path: string) => {
      if (path.startsWith('/reports/budget')) return { data: buildSampleReport() };
      if (path === '/budgets') return { data: sampleBudgets };
      if (path.startsWith('/reports/trends/items')) {
        return {
          data: {
            items: [
              {
                id: 'tx-big-1',
                description: 'ANNIVERSARY STEAKHOUSE',
                merchant: 'Anniversary Steakhouse',
                account_name: 'Chase Card 1',
                purchase_date: '2026-12-14',
                amount_minor: -32000,
                contribution_minor: 32000,
                kind: 'expense',
                spend_type: 'regular',
              },
            ],
            total: 1,
            total_contribution_minor: 32000,
          },
        };
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    render(
      <BudgetView
        month="2026-12"
        basis="actual"
        categories={categories}
        categoryColors={categoryColors}
        revision={1}
        load={load}
        onUpdateTx={onUpdateTx}
        onUpdateItemById={onUpdateItemById}
        onDeleteTx={vi.fn()}
        onSaveAllocation={vi.fn()}
        onRemoveAllocation={vi.fn()}
        onCreateRuleFromTx={vi.fn()}
        onBudgetsSaved={vi.fn()}
      />,
    );

    // Hero cards: Watch pace ($940 / $1,600 = 58.75% at 48.38% elapsed), Non-essential +27% vs 3-mo avg, Exceptional $1,150.
    await screen.findByText('$660.00 left');
    expect(screen.getByText('Watch pace')).toBeTruthy();
    expect(screen.getByText('↑ 27% vs 3-mo avg')).toBeTruthy();
    expect(screen.getByText('$635.00')).toBeTruthy();

    // Non-essential budgeted list shows over-budget Dining ($70.00 over) above net-credit Shopping.
    const nonEssList = screen.getByRole('list', { name: 'Non-essential budgeted categories' });
    const nonEssButtons = within(nonEssList).getAllByRole('button');
    expect(nonEssButtons[0].textContent).toContain('Dining');
    expect(nonEssButtons[0].textContent).toContain('$70.00 over');
    expect(nonEssButtons[1].textContent).toContain('Shopping');
    expect(nonEssButtons[1].textContent).toContain('Net credit (-$30.00)');
    expect(nonEssButtons[1].textContent).toContain('+$1,150.00 exceptional');

    // Unbudgeted regular spending lists Subscriptions and Uncategorized.
    const unbudgetedList = screen.getByRole('list', { name: 'Unbudgeted regular spending categories' });
    expect(unbudgetedList.textContent).toContain('Subscriptions');
    expect(unbudgetedList.textContent).toContain('Uncategorized');

    // Click Dining budget bar -> opens TrendItemsDialog filtered to regular=true & exceptional=false.
    fireEvent.click(nonEssButtons[0]);
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('Anniversary Steakhouse');
    expect(
      load.mock.calls.some(
        ([p]) =>
          typeof p === 'string' &&
          p.includes('/reports/trends/items?') &&
          p.includes('category_id=cat-dining') &&
          p.includes('regular=true') &&
          p.includes('exceptional=false'),
      ),
    ).toBe(true);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close transaction details' }));

    // 1-tap Mark exceptional on $250+ large regular item calls onUpdateTx without opening TransactionInspector.
    const markBtn = screen.getByRole('button', { name: 'Mark Anniversary Steakhouse as exceptional' });
    fireEvent.click(markBtn);
    await waitFor(() =>
      expect(onUpdateTx).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'tx-big-1' }),
        { spend_type: 'exceptional' },
      ),
    );
    expect(screen.queryByRole('dialog', { name: /Transaction details/i })).toBeNull();

    // Clicking an Exceptional purchase card opens TransactionInspector.
    fireEvent.click(screen.getByText('Micro Center'));
    const inspector = await screen.findByRole('dialog', { name: /Transaction details: Micro Center/i });
    expect(within(inspector).getByText('MICRO CENTER LAPTOP')).toBeTruthy();
    fireEvent.click(within(inspector).getByRole('button', { name: 'Close transaction details' }));
  });

  it('edits presets, autofills 3-month average, toggles tier, validates errors, and saves via PUT /budgets', async () => {
    let putBody: any = null;
    const onBudgetsSaved = vi.fn().mockResolvedValue(undefined);
    const load = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.startsWith('/reports/budget')) return { data: buildSampleReport() };
      if (path === '/budgets' && (!init?.method || init.method === 'GET')) {
        return { data: sampleBudgets };
      }
      if (path === '/budgets' && init?.method === 'PUT') {
        putBody = JSON.parse(String(init.body));
        return { data: sampleBudgets };
      }
      throw new Error(`Unexpected request: ${path}`);
    });

    render(
      <BudgetView
        month="2026-12"
        basis="actual"
        categories={categories}
        categoryColors={categoryColors}
        revision={1}
        load={load}
        onUpdateTx={vi.fn()}
        onUpdateItemById={vi.fn()}
        onDeleteTx={vi.fn()}
        onSaveAllocation={vi.fn()}
        onRemoveAllocation={vi.fn()}
        onCreateRuleFromTx={vi.fn()}
        onBudgetsSaved={onBudgetsSaved}
      />,
    );

    await screen.findByText('$660.00 left');
    fireEvent.click(screen.getByRole('button', { name: /Edit budgets/i }));

    const modal = await screen.findByRole('dialog', { name: 'Edit category budgets' });

    // 1-tap autofill 3-mo avg on Dining ($485.00 -> "485").
    fireEvent.click(within(modal).getByRole('button', { name: 'Use 3-month average for Dining' }));
    const diningInput = within(modal).getByLabelText('Monthly budget for Dining') as HTMLInputElement;
    expect(diningInput.value).toBe('485');

    // Toggle Subscriptions from Non-essential to Essential and enter invalid amount first.
    const subsTierGroup = within(modal).getByRole('group', { name: 'Tier for Subscriptions' });
    fireEvent.click(within(subsTierGroup).getByRole('button', { name: 'Essential' }));
    const subsInput = within(modal).getByLabelText('Monthly budget for Subscriptions');
    fireEvent.change(subsInput, { target: { value: '0' } });

    fireEvent.click(within(modal).getByRole('button', { name: 'Save budgets' }));
    const alert = await within(modal).findByRole('alert');
    expect(alert.textContent).toContain('Subscriptions');
    expect(putBody).toBeNull();

    // Fix Subscriptions input to $75.50, clear Shopping preset, and save.
    fireEvent.change(subsInput, { target: { value: '75.50' } });
    fireEvent.change(within(modal).getByLabelText('Monthly budget for Shopping'), {
      target: { value: '' },
    });
    fireEvent.click(within(modal).getByRole('button', { name: 'Save budgets' }));

    await waitFor(() => expect(putBody).toBeTruthy());
    expect(putBody).toEqual({
      items: [
        { category_id: 'cat-dining', is_essential: false, monthly_budget_minor: 48500 },
        { category_id: 'cat-groc', is_essential: true, monthly_budget_minor: 80000 },
        { category_id: 'cat-shop', is_essential: false, monthly_budget_minor: null },
        { category_id: 'cat-subs', is_essential: true, monthly_budget_minor: 7550 },
      ],
    });
    expect(onBudgetsSaved).toHaveBeenCalledWith('Saved 3 monthly category budgets.');
  });
});
