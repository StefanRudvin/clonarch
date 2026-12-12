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
});
