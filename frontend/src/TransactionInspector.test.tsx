// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import TransactionInspector, { type TransactionInspectorProps } from './TransactionInspector';
import TransactionsView from './TransactionsView';
import type { Tx } from './TransactionList';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const categories = [
  { id: 'dining', name: 'Dining' },
  { id: 'insurance', name: 'Insurance' },
  { id: 'other', name: 'Other' },
];

const bankTx: Tx = {
  id: 'tx-bank-1',
  account_id: 'acct-1',
  account_name: 'Chase Sapphire',
  amount_minor: -12450,
  currency: 'USD',
  purchase_date: '2026-10-14',
  posted_date: '2026-10-16',
  date_provenance: 'purchase_date',
  description: 'TST* CAVA GRILL #0042 NEW YORK NY',
  merchant: 'Cava Grill',
  kind: 'expense',
  category_id: 'dining',
  category: 'Dining',
  spend_type: 'regular',
  event: null,
  source: 'plaid',
  recurring_id: null,
  can_delete: false,
  allocation: null,
};

const manualTx: Tx = {
  ...bankTx,
  id: 'tx-manual-1',
  account_name: 'Household Cash',
  amount_minor: -60000,
  description: 'Annual auto insurance renewal',
  merchant: 'Acme Insurance',
  category_id: 'insurance',
  category: 'Insurance',
  spend_type: 'exceptional',
  source: 'manual',
  can_delete: true,
};

function makeProps(
  overrides: Partial<TransactionInspectorProps> = {},
): TransactionInspectorProps {
  return {
    transaction: bankTx,
    categories,
    onClose: vi.fn(),
    onUpdate: vi.fn().mockResolvedValue(undefined),
    onDelete: vi.fn().mockResolvedValue(undefined),
    onSaveAllocation: vi.fn().mockResolvedValue(undefined),
    onRemoveAllocation: vi.fn().mockResolvedValue(undefined),
    onCreateRuleFromTx: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe('TransactionInspector', () => {
  it('returns null when transaction is null', () => {
    const { container } = render(<TransactionInspector {...makeProps({ transaction: null })} />);
    expect(container.firstChild).toBeNull();
  });

  it('renders merchant, account, tabular amount, raw bank description, source badge, and delete protection for bank transactions', () => {
    render(<TransactionInspector {...makeProps()} />);

    const dialog = screen.getByRole('dialog', { name: 'Transaction details: Cava Grill' });
    expect(dialog).toBeTruthy();
    expect(screen.getByText('Chase Sapphire · 2026-10-14')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Cava Grill' })).toBeTruthy();
    const amountEl = screen.getByText('-$124.50');
    expect(amountEl.className).toContain('tabular-nums');
    expect(screen.getByText('TST* CAVA GRILL #0042 NEW YORK NY')).toBeTruthy();
    expect(screen.getByText('Plaid')).toBeTruthy();
    expect(screen.getByText('Bank or imported transaction (delete protected)')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Delete transaction/ })).toBeNull();
    expect(screen.getByText(/Purchased 2026-10-14 · Posted 2026-10-16/)).toBeTruthy();
  });

  it('edits category, toggles Regular <-> Exceptional, and changes transaction kind', async () => {
    const onUpdate = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(<TransactionInspector {...makeProps({ onUpdate })} />);

    fireEvent.change(screen.getByLabelText('Inspector category'), {
      target: { value: 'other' },
    });
    await waitFor(() =>
      expect(onUpdate).toHaveBeenCalledWith(bankTx, { category_id: 'other' }),
    );

    const regularBtn = screen.getByRole('button', { name: 'Regular' });
    const exceptionalBtn = screen.getByRole('button', { name: 'Exceptional' });
    expect(regularBtn.getAttribute('aria-pressed')).toBe('true');
    expect(exceptionalBtn.getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(exceptionalBtn);
    await waitFor(() =>
      expect(onUpdate).toHaveBeenCalledWith(bankTx, { spend_type: 'exceptional' }),
    );

    const updatedTx: Tx = { ...bankTx, spend_type: 'exceptional' };
    rerender(<TransactionInspector {...makeProps({ transaction: updatedTx, onUpdate })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Regular' }));
    await waitFor(() =>
      expect(onUpdate).toHaveBeenCalledWith(updatedTx, { spend_type: 'regular' }),
    );

    fireEvent.change(screen.getByLabelText('Inspector transaction kind'), {
      target: { value: 'transfer' },
    });
    await waitFor(() =>
      expect(onUpdate).toHaveBeenCalledWith(updatedTx, { kind: 'transfer' }),
    );
  });

  it('supports inline Spread annual bill: selecting 12 mo preset, saving allocation, and removing allocation', async () => {
    const onSaveAllocation = vi.fn().mockResolvedValue(undefined);
    const onRemoveAllocation = vi.fn().mockResolvedValue(undefined);

    const { rerender } = render(
      <TransactionInspector
        {...makeProps({
          transaction: manualTx,
          onSaveAllocation,
          onRemoveAllocation,
        })}
      />,
    );

    expect(screen.getByText('Off')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Remove spread' })).toBeNull();

    // Switch to 6 mo first, then click 12 mo preset pill to verify preset interaction
    fireEvent.click(screen.getByRole('button', { name: '6 mo' }));
    expect((screen.getByLabelText('Spread months') as HTMLSelectElement).value).toBe('6');

    fireEvent.click(screen.getByRole('button', { name: '12 mo' }));
    expect((screen.getByLabelText('Spread months') as HTMLSelectElement).value).toBe('12');

    const monthInput = screen.getByLabelText('Spread first month') as HTMLInputElement;
    expect(monthInput.value).toBe('2026-10');
    fireEvent.change(monthInput, { target: { value: '2026-11' } });

    fireEvent.click(screen.getByRole('button', { name: 'Save spread' }));
    await waitFor(() =>
      expect(onSaveAllocation).toHaveBeenCalledWith(manualTx, '2026-11', 12),
    );

    const allocatedTx: Tx = {
      ...manualTx,
      allocation: { start_month: '2026-11', end_month_exclusive: '2027-11' },
    };
    rerender(
      <TransactionInspector
        {...makeProps({
          transaction: allocatedTx,
          onSaveAllocation,
          onRemoveAllocation,
        })}
      />,
    );

    expect(screen.getByText('2026-11 → 2027-11 (12 mo)')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Remove spread' }));
    await waitFor(() => expect(onRemoveAllocation).toHaveBeenCalledWith(allocatedTx));
  });

  it('invokes onCreateRuleFromTx when clicking "Create rule from this merchant"', async () => {
    const onCreateRuleFromTx = vi.fn().mockResolvedValue(undefined);
    render(<TransactionInspector {...makeProps({ onCreateRuleFromTx })} />);

    fireEvent.click(screen.getByRole('button', { name: 'Create rule from this merchant' }));
    await waitFor(() => expect(onCreateRuleFromTx).toHaveBeenCalledWith(bankTx));
  });

  it('deletes a manual transaction after confirmation and closes the drawer', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const onDelete = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();

    render(
      <TransactionInspector
        {...makeProps({ transaction: manualTx, onDelete, onClose })}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /Delete transaction/ }));
    await waitFor(() => expect(onDelete).toHaveBeenCalledWith(manualTx));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it('closes via Close button, Escape key, and backdrop click', () => {
    const onClose = vi.fn();
    const { container } = render(<TransactionInspector {...makeProps({ onClose })} />);

    fireEvent.click(screen.getByRole('button', { name: 'Close transaction details' }));
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(2);

    const backdrop = container.querySelector('.inspector-backdrop') as HTMLElement;
    expect(backdrop).toBeTruthy();
    // Clicking inside the drawer must not close via backdrop handler
    const drawer = screen.getByRole('dialog');
    fireEvent.mouseDown(drawer);
    expect(onClose).toHaveBeenCalledTimes(2);

    fireEvent.mouseDown(backdrop);
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it('renders an alert without closing when an update fails', async () => {
    const onUpdate = vi.fn().mockRejectedValueOnce(new Error('Expense amounts must be negative'));
    const onClose = vi.fn();

    render(<TransactionInspector {...makeProps({ onUpdate, onClose })} />);

    fireEvent.change(screen.getByLabelText('Inspector transaction kind'), {
      target: { value: 'refund' },
    });

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Expense amounts must be negative');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('edits effective date, displays original bank date when locked, and supports resetting to bank date', async () => {
    const onUpdate = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(<TransactionInspector {...makeProps({ onUpdate })} />);

    const dateInput = screen.getByLabelText('Inspector effective date') as HTMLInputElement;
    expect(dateInput.value).toBe('2026-10-14');
    expect(screen.queryByRole('button', { name: 'Save date' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reset to bank date' })).toBeNull();

    fireEvent.change(dateInput, { target: { value: '2026-11-01' } });
    const saveDateBtn = screen.getByRole('button', { name: 'Save date' });
    fireEvent.click(saveDateBtn);
    await waitFor(() =>
      expect(onUpdate).toHaveBeenCalledWith(bankTx, { purchase_date: '2026-11-01' }),
    );

    const lockedTx: Tx = {
      ...bankTx,
      purchase_date: '2026-11-01',
      source_purchase_date: '2026-10-14',
      date_locked: true,
      date_provenance: 'user',
    };
    rerender(<TransactionInspector {...makeProps({ transaction: lockedTx, onUpdate })} />);

    expect(
      screen.getByText(/Adjusted from bank date 2026-10-14 · Posted 2026-10-16/),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Save date' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Reset to bank date' }));
    await waitFor(() =>
      expect(onUpdate).toHaveBeenCalledWith(lockedTx, { reset_purchase_date: true }),
    );
  });
});

describe('TransactionsView integration', () => {
  it('groups by date in month scope, opens the inspector on row click, and supports all-months RE2 search', async () => {
    const load = vi.fn().mockResolvedValue({
      data: { items: [bankTx], total: 1, offset: 0, limit: 50 },
    });
    const onUpdate = vi.fn().mockResolvedValue(undefined);

    render(
      <TransactionsView
        month="2026-10"
        transactions={[bankTx, { ...manualTx, purchase_date: '2026-10-12' }]}
        categories={categories}
        load={load}
        revision={0}
        onUpdate={onUpdate}
        onDelete={vi.fn().mockResolvedValue(undefined)}
        onSaveAllocation={vi.fn().mockResolvedValue(undefined)}
        onRemoveAllocation={vi.fn().mockResolvedValue(undefined)}
        onCreateRuleFromTx={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    // Date headers rendered when grouped by date
    expect(document.querySelectorAll('.date-group-header')).toHaveLength(2);

    // Interacting with inline category pill updates without opening drawer
    const categorySelects = screen.getAllByLabelText('Category');
    fireEvent.click(categorySelects[0]);
    expect(screen.queryByRole('dialog')).toBeNull();

    // Clicking the transaction title opens the slide-over inspector
    fireEvent.click(screen.getByText('Cava Grill'));
    expect(screen.getByRole('dialog', { name: 'Transaction details: Cava Grill' })).toBeTruthy();

    // Moving a transaction's effective date into another month closes the single-month inspector cleanly
    fireEvent.change(screen.getByLabelText('Inspector effective date'), {
      target: { value: '2026-11-01' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save date' }));
    await waitFor(() =>
      expect(onUpdate).toHaveBeenCalledWith(bankTx, { purchase_date: '2026-11-01' }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    // Switching to All months queries POST /transactions/search
    fireEvent.click(screen.getByRole('button', { name: 'All months' }));
    await waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    expect(load.mock.calls[0][0]).toBe('/transactions/search');
    expect(JSON.parse(load.mock.calls[0][1].body)).toMatchObject({
      query: '',
      mode: 'text',
      offset: 0,
      limit: 50,
    });
  });
});
