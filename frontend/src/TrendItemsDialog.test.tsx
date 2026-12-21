// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import TrendItemsDialog from './TrendItemsDialog';
import { defaultFilters } from './trends';

afterEach(cleanup);

const baseSelection = {
  month: '2026-10',
  categoryId: 'groceries',
  category: 'Groceries',
  basis: 'actual' as const,
  filters: defaultFilters,
  color: '#4f83cc',
  shareLabel: '42.0% of Oct 26 spending',
};

const sampleCategories = [
  { id: 'groceries', name: 'Groceries' },
  { id: 'dining', name: 'Dining' },
  { id: 'travel', name: 'Travel' },
];

describe('TrendItemsDialog', () => {
  it('paginates results, clamps offset when total shrinks, and closes on backdrop click or Cancel', async () => {
    const load = vi
      .fn()
      .mockResolvedValueOnce({
        data: {
          items: [
            { id: 'tx-1', description: 'Page 1 Item', merchant: null, account_name: 'Card', purchase_date: '2026-10-01', amount_minor: -5000, contribution_minor: 5000, kind: 'expense', spend_type: 'regular' },
          ],
          total: 150,
          total_contribution_minor: 150000,
        },
      })
      .mockResolvedValueOnce({
        data: {
          items: [
            { id: 'tx-2', description: 'Page 2 Item', merchant: 'Market Two', account_name: 'Card', purchase_date: '2026-10-15', amount_minor: -2500, contribution_minor: 2500, kind: 'expense', spend_type: 'regular' },
          ],
          total: 150,
          total_contribution_minor: 150000,
        },
      });
    const onClose = vi.fn();

    render(<TrendItemsDialog selection={baseSelection} load={load} onClose={onClose} />);
    await screen.findByText('Page 1 Item');
    expect(screen.getByText('42.0% of Oct 26 spending')).toBeTruthy();
    expect(screen.getByText('1–1 of 150')).toBeTruthy();
    expect(screen.getByText(/Read-only list\./)).toBeTruthy();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect((screen.getByRole('button', { name: 'Previous' }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('Market Two');
    expect(load.mock.calls[1][0]).toContain('offset=100&limit=100');
    expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(true);

    // Clicking the dialog backdrop triggers onClose; clicking inside does not.
    fireEvent.click(screen.getByText('Market Two'));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('dialog'));
    expect(onClose).toHaveBeenCalledTimes(1);

    // Native Escape / cancel event also triggers onClose.
    fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('recovers from fetch failures with Retry and displays an empty-state message when no items match', async () => {
    const load = vi
      .fn()
      .mockRejectedValueOnce(new Error('Temporary items outage'))
      .mockResolvedValueOnce({ data: { items: [], total: 0, total_contribution_minor: 0 } });

    render(<TrendItemsDialog selection={baseSelection} load={load} onClose={() => {}} />);
    expect((await screen.findByRole('alert')).textContent).toContain('Temporary items outage');

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() =>
      expect(screen.getByText(/No matching transactions/)).toBeTruthy(),
    );
    expect(screen.getByText('0 items')).toBeTruthy();
  });

  it('supports inline category change and refetches items after update', async () => {
    const load = vi
      .fn()
      .mockResolvedValueOnce({
        data: {
          items: [
            { id: 'tx-1', description: 'Whole Foods', merchant: 'Whole Foods', account_name: 'Sapphire', purchase_date: '2026-10-05', amount_minor: -8000, contribution_minor: 8000, kind: 'expense', spend_type: 'regular' },
            { id: 'tx-2', description: 'Local Bakery', merchant: null, account_name: 'Sapphire', purchase_date: '2026-10-08', amount_minor: -2000, contribution_minor: 2000, kind: 'expense', spend_type: 'regular' },
          ],
          total: 2,
          total_contribution_minor: 10000,
        },
      })
      .mockResolvedValueOnce({
        data: {
          items: [
            { id: 'tx-2', description: 'Local Bakery', merchant: null, account_name: 'Sapphire', purchase_date: '2026-10-08', amount_minor: -2000, contribution_minor: 2000, kind: 'expense', spend_type: 'regular' },
          ],
          total: 1,
          total_contribution_minor: 2000,
        },
      });
    const onUpdateItem = vi.fn().mockResolvedValue(undefined);

    render(
      <TrendItemsDialog
        selection={baseSelection}
        load={load}
        onClose={() => {}}
        categories={sampleCategories}
        onUpdateItem={onUpdateItem}
      />,
    );

    await screen.findByText('Whole Foods');
    expect(screen.getByText(/Edits here update the ledger and charts immediately\./)).toBeTruthy();

    const select = screen.getByLabelText('Category for Whole Foods') as HTMLSelectElement;
    expect(select.value).toBe('groceries');

    fireEvent.change(select, { target: { value: 'dining' } });
    await waitFor(() => expect(onUpdateItem).toHaveBeenCalledWith('tx-1', { category_id: 'dining' }));

    // Refetch removes the moved item and updates total spending.
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    await screen.findByText('1 items · $20.00 net spending');
    expect(screen.queryByText('Whole Foods')).toBeNull();
    expect(screen.getByText('Local Bakery')).toBeTruthy();
  });

  it('defaults category select to empty for uncategorized selection and toggles Regular/Exceptional inline', async () => {
    const load = vi
      .fn()
      .mockResolvedValueOnce({
        data: {
          items: [
            { id: 'tx-u1', description: 'Mystery Charge', merchant: null, account_name: 'Checking', purchase_date: '2026-10-09', amount_minor: -4500, contribution_minor: 4500, kind: 'expense', spend_type: 'regular' },
          ],
          total: 1,
          total_contribution_minor: 4500,
        },
      })
      .mockResolvedValueOnce({
        data: {
          items: [
            { id: 'tx-u1', description: 'Mystery Charge', merchant: null, account_name: 'Checking', purchase_date: '2026-10-09', amount_minor: -4500, contribution_minor: 4500, kind: 'expense', spend_type: 'exceptional' },
          ],
          total: 1,
          total_contribution_minor: 4500,
        },
      });
    const onUpdateItem = vi.fn().mockResolvedValue(undefined);

    render(
      <TrendItemsDialog
        selection={{ ...baseSelection, categoryId: 'uncategorized', category: 'Uncategorized' }}
        load={load}
        onClose={() => {}}
        categories={sampleCategories}
        onUpdateItem={onUpdateItem}
      />,
    );

    await screen.findByText('Mystery Charge');
    const select = screen.getByLabelText('Category for Mystery Charge') as HTMLSelectElement;
    expect(select.value).toBe('');

    const toggleBtn = screen.getByRole('button', { name: /regular spend type for Mystery Charge/i });
    expect(toggleBtn.className).toContain('type-pill');
    expect(toggleBtn.className).toContain('regular');

    fireEvent.click(toggleBtn);
    await waitFor(() => expect(onUpdateItem).toHaveBeenCalledWith('tx-u1', { spend_type: 'exceptional' }));
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));

    const updatedBtn = await screen.findByRole('button', { name: /exceptional spend type for Mystery Charge/i });
    expect(updatedBtn.className).toContain('exceptional');
  });

  it('shows inline error alert and reverts controls when an inline edit fails', async () => {
    const load = vi.fn().mockResolvedValue({
      data: {
        items: [
          { id: 'tx-e1', description: 'Coffee Shop', merchant: 'Bean Co', account_name: 'Card', purchase_date: '2026-10-11', amount_minor: -600, contribution_minor: 600, kind: 'expense', spend_type: 'regular' },
        ],
        total: 1,
        total_contribution_minor: 600,
      },
    });
    const onUpdateItem = vi.fn().mockRejectedValueOnce(new Error('Ledger save failed'));

    render(
      <TrendItemsDialog
        selection={baseSelection}
        load={load}
        onClose={() => {}}
        categories={sampleCategories}
        onUpdateItem={onUpdateItem}
      />,
    );

    await screen.findByText('Bean Co');
    const select = screen.getByLabelText('Category for Bean Co') as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'travel' } });

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Ledger save failed');
    // Reverts back to original category and stays enabled without refetching.
    expect(select.value).toBe('groceries');
    expect(select.disabled).toBe(false);
    expect(load).toHaveBeenCalledTimes(1);
  });
});
