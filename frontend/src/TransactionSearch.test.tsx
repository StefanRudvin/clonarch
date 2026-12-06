// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import TransactionSearch from './TransactionSearch';
import TransactionList, { type Tx } from './TransactionList';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const row: Tx = { id: 'example', account_id: 'account', account_name: 'Synthetic account', amount_minor: -12345, currency: 'USD',
  purchase_date: '2023-04-03', posted_date: '2023-04-05', date_provenance: 'purchase_date', description: 'CAVA 42 receipt', merchant: 'CAVA',
  kind: 'expense', category_id: 'dining', category: 'Dining', spend_type: 'regular', source: 'manual', event: null,
  recurring_id: null, can_delete: true, allocation: null };
const categories = new Map([['dining', 'Dining'], ['other', 'Other']]);
const data = (total = 1, offset = 0, items = [row]) => ({ data: { items, total, offset, limit: 50 } });
const props = (load: ReturnType<typeof vi.fn>) => ({ categories, load, revision: 0, onUpdate: vi.fn().mockResolvedValue(undefined),
  onDelete: vi.fn().mockResolvedValue(undefined), onAllocate: vi.fn() });
const body = (load: ReturnType<typeof vi.fn>) => JSON.parse(load.mock.calls.at(-1)![1].body);

it('loads all months with no month filter and displays the full year with existing edit controls', async () => {
  const load = vi.fn().mockResolvedValue(data());
  render(<TransactionSearch {...props(load)}/>);
  await screen.findByText('2023-04-03');
  expect(load.mock.calls[0][0]).toBe('/transactions/search');
  expect(load.mock.calls[0][1].method).toBe('POST');
  expect(body(load)).toEqual({ query: '', mode: 'text', offset: 0, limit: 50, hide_non_expenses: false, uncategorized: false });
  expect(screen.getByLabelText('Category')).toBeTruthy();
  expect(screen.getByLabelText('Transaction kind')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'regular' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Spread bill' })).toBeTruthy();
  expect(screen.getByRole('button', { name: /Delete transaction/ })).toBeTruthy();
  expect(screen.queryByRole('searchbox', { name: 'Search transactions' })).toBeNull();
});

it('searches with RE2 mode, paginates server results and resets the page for a new query or filter', async () => {
  const load = vi.fn().mockImplementation((_path, options) => {
    const request = JSON.parse(options.body);
    return Promise.resolve(data(307, request.offset));
  });
  render(<TransactionSearch {...props(load)}/>);
  await screen.findByText('Page 1 of 7');
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'cava|marshall' } });
  fireEvent.change(screen.getByLabelText('Match mode'), { target: { value: 'regex' } });
  fireEvent.click(screen.getByRole('button', { name: 'Search' }));
  await waitFor(() => expect(body(load).query).toBe('cava|marshall'));
  await screen.findByText('Page 1 of 7');
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
  await screen.findByText('Page 2 of 7');
  expect(body(load)).toMatchObject({ query: 'cava|marshall', mode: 'regex', offset: 50 });
  fireEvent.click(screen.getByLabelText('Only uncategorized'));
  await screen.findByText('Page 1 of 7');
  expect(body(load)).toMatchObject({ uncategorized: true, offset: 0 });
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
  await screen.findByText('Page 2 of 7');
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'new query' } });
  fireEvent.click(screen.getByRole('button', { name: 'Search' }));
  await waitFor(() => expect(body(load)).toMatchObject({ query: 'new query', offset: 0 }));
});

it('preserves invalid regex input and shows a recoverable error rather than false empty results', async () => {
  const load = vi.fn().mockResolvedValue(data());
  render(<TransactionSearch {...props(load)}/>);
  await screen.findByText('2023-04-03');
  load.mockRejectedValueOnce(new Error('Invalid or unsupported RE2 regex'));
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: '[' } });
  fireEvent.change(screen.getByLabelText('Match mode'), { target: { value: 'regex' } });
  fireEvent.click(screen.getByRole('button', { name: 'Search' }));
  expect((await screen.findByRole('alert')).textContent).toContain('Invalid or unsupported RE2 regex');
  expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('[');
  expect(screen.queryByText('No matching transactions')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry search' }));
  await screen.findByText('2023-04-03');
});

it('saves category, spend type and kind edits through existing callbacks and refreshes matching results', async () => {
  const load = vi.fn().mockResolvedValue(data()), callbacks = props(load);
  render(<TransactionSearch {...callbacks}/>);
  await screen.findByText('2023-04-03');
  fireEvent.change(screen.getByLabelText('Category'), { target: { value: 'other' } });
  await waitFor(() => expect(callbacks.onUpdate).toHaveBeenCalledWith(row, { category_id: 'other' }));
  await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
  await screen.findByText('2023-04-03');
  fireEvent.click(screen.getByRole('button', { name: 'regular' }));
  await waitFor(() => expect(callbacks.onUpdate).toHaveBeenCalledWith(row, { spend_type: 'exceptional' }));
  await waitFor(() => expect(load).toHaveBeenCalledTimes(3));
  await screen.findByText('2023-04-03');
  fireEvent.change(screen.getByLabelText('Transaction kind'), { target: { value: 'transfer' } });
  await waitFor(() => expect(callbacks.onUpdate).toHaveBeenCalledWith(row, { kind: 'transfer' }));
  await waitFor(() => expect(load).toHaveBeenCalledTimes(4));
  await screen.findByText('2023-04-03');
  fireEvent.click(screen.getByRole('button', { name: 'Spread bill' }));
  expect(callbacks.onAllocate).toHaveBeenCalledWith(row);
});

it('leaves failed edits visible and reports the server error without falsely refreshing/saving', async () => {
  const load = vi.fn().mockResolvedValue(data()), callbacks = props(load);
  callbacks.onUpdate.mockRejectedValueOnce(new Error('Expense amounts must be negative'));
  render(<TransactionSearch {...callbacks}/>);
  await screen.findByText('2023-04-03');
  fireEvent.change(screen.getByLabelText('Transaction kind'), { target: { value: 'refund' } });
  expect((await screen.findByRole('alert')).textContent).toContain('Expense amounts must be negative');
  expect(load).toHaveBeenCalledTimes(1);
  expect(screen.getByText('2023-04-03')).toBeTruthy();
});

it('deletes a manual result with confirmation and refetches without dropping the current search', async () => {
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  const load = vi.fn().mockResolvedValue(data()), callbacks = props(load);
  render(<TransactionSearch {...callbacks}/>);
  await screen.findByText('2023-04-03');
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'cava' } });
  fireEvent.click(screen.getByRole('button', { name: 'Search' }));
  await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
  await screen.findByText('2023-04-03');
  load.mockResolvedValue(data(0, 0, []));
  fireEvent.click(screen.getByRole('button', { name: /Delete transaction/ }));
  await screen.findByText(/No matching transactions/);
  expect(callbacks.onDelete).toHaveBeenCalledWith(row);
  expect(body(load).query).toBe('cava');
});

it('ignores superseded responses and reloads for outside ledger changes', async () => {
  let resolveOld!: (response: ReturnType<typeof data>) => void;
  const load = vi.fn().mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; })).mockResolvedValue(data());
  const callbacks = props(load);
  const { rerender } = render(<TransactionSearch {...callbacks}/>);
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'newer' } });
  fireEvent.click(screen.getByRole('button', { name: 'Search' }));
  await screen.findByText('2023-04-03');
  expect(load.mock.calls[0][1].signal.aborted).toBe(true);
  resolveOld(data(999, 0, [{ ...row, description: 'Stale merchant', merchant: null }]));
  await waitFor(() => expect(screen.queryByText('Stale merchant')).toBeNull());
  rerender(<TransactionSearch {...callbacks} revision={1}/>);
  await waitFor(() => expect(load).toHaveBeenCalledTimes(3));
  expect(body(load).query).toBe('newer');
});

it('recovers from an emptied final page after records change', async () => {
  const load = vi.fn().mockImplementation((_path, options) => Promise.resolve(data(51, JSON.parse(options.body).offset)));
  const callbacks = props(load);
  const { rerender } = render(<TransactionSearch {...callbacks}/>);
  await screen.findByText('Page 1 of 2');
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
  await screen.findByText('Page 2 of 2');
  load.mockImplementation((_path, options) => {
    const offset = JSON.parse(options.body).offset;
    return Promise.resolve(data(50, offset, offset ? [] : [row]));
  });
  rerender(<TransactionSearch {...callbacks} revision={1}/>);
  await screen.findByText('Page 1 of 1');
  expect(body(load).offset).toBe(0);
});

it('retains monthly-list local search and filters after shared-list extraction', () => {
  const rows = [
    row,
    { ...row, id: 'other', merchant: null, description: 'Other payment', kind: 'income', category_id: null },
    { ...row, id: 'ref', merchant: null, description: 'Store refund', kind: 'refund', amount_minor: 500 },
  ];
  const { rerender } = render(<TransactionList rows={rows} categories={categories} onUpdate={vi.fn()} onAllocate={vi.fn()} onDelete={vi.fn()}/>);
  expect(screen.getAllByRole('button', { name: 'Spread bill' })).toHaveLength(2);
  rerender(<TransactionList rows={rows} categories={categories} expensesOnly onUpdate={vi.fn()} onAllocate={vi.fn()} onDelete={vi.fn()}/>);
  expect(screen.getByText('CAVA')).toBeTruthy();
  expect(screen.queryByText('Store refund')).toBeNull();
  expect(screen.queryByText('Other payment')).toBeNull();
  rerender(<TransactionList rows={rows} categories={categories} onUpdate={vi.fn()} onAllocate={vi.fn()} onDelete={vi.fn()}/>);
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'cava' } });
  expect(screen.queryByText('Other payment')).toBeNull();
  expect(screen.getByText('CAVA')).toBeTruthy();
});

it('avoids duplicate search fetches when parent manages revision refreshes', async () => {
  const load = vi.fn().mockResolvedValue(data()), callbacks = props(load);
  render(<TransactionSearch {...callbacks} refreshOnMutation={false}/>);
  await screen.findByText('2023-04-03');
  fireEvent.change(screen.getByLabelText('Category'), { target: { value: 'other' } });
  await waitFor(() => expect(callbacks.onUpdate).toHaveBeenCalledWith(row, { category_id: 'other' }));
  expect(load).toHaveBeenCalledTimes(1);
});
