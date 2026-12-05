// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { amountInCents, ManualTransactionForm, RecurringExpenses } from './ManualTransactions';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const accounts = [{ id: 'offline', name: 'Unconnected account', owner: 'Household', kind: 'other' }];
const categories = [{ id: 'utilities', name: 'Utilities' }];
const row = { id: 'schedule', version: 3, account_name: 'Unconnected account', description: 'Synthetic utility', amount_minor: -12345,
  category_id: 'utilities', category: 'Utilities', spend_type: 'regular', start_date: '2024-01-31', end_date: null, next_date: '2026-11-30', active: true };
const fill = () => {
  fireEvent.change(screen.getByLabelText('Amount (USD)'), { target: { value: '123.45' } });
  fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Synthetic utility' } });
  fireEvent.change(screen.getByLabelText('Category'), { target: { value: 'utilities' } });
  fireEvent.change(screen.getByLabelText('Spending type'), { target: { value: 'exceptional' } });
};

describe('manual monthly payment form', () => {
  it('converts decimal text to integer cents without rounding or accepting fractional cents', () => {
    expect(amountInCents('0.29')).toBe(29);
    expect(amountInCents('123.4')).toBe(12340);
    expect(amountInCents('1000000000.00')).toBe(100000000000);
    for (const bad of ['0', '-1', '1.999', '1e5', 'NaN', '1000000000.01', '']) expect(() => amountInCents(bad)).toThrow();
  });
  it('keeps one-time entry as the default with explicitly chosen category and spending type', async () => {
    const load = vi.fn().mockResolvedValue({ data: {} }), saved = vi.fn().mockResolvedValue(undefined);
    render(<ManualTransactionForm accounts={accounts} categories={categories} load={load} onSaved={saved}/>);
    expect((screen.getByLabelText('Repeat monthly') as HTMLInputElement).checked).toBe(false);
    fill();
    fireEvent.change(screen.getByLabelText('Purchase date'), { target: { value: '2024-02-03' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add transaction' }));
    await waitFor(() => expect(saved).toHaveBeenCalledWith('Transaction saved'));
    expect(load.mock.calls[0][0]).toBe('/transactions');
    expect(JSON.parse(load.mock.calls[0][1].body)).toEqual({ account_id: 'offline', amount_minor: -12345, description: 'Synthetic utility', category_id: 'utilities', spend_type: 'exceptional', kind: 'expense', purchase_date: '2024-02-03', posted_date: null });
  });
  it('submits a monthly schedule only, with dates, category and an idempotent key on LAN HTTP', async () => {
    const load = vi.fn().mockResolvedValue({ data: {} }), saved = vi.fn().mockResolvedValue(undefined);
    render(<ManualTransactionForm accounts={accounts} categories={categories} load={load} onSaved={saved}/>);
    fill();
    fireEvent.click(screen.getByLabelText('Repeat monthly'));
    fireEvent.change(screen.getByLabelText('Start date'), { target: { value: '2024-01-31' } });
    fireEvent.change(screen.getByLabelText('End date (optional)'), { target: { value: '2025-12-31' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add monthly payment' }));
    await waitFor(() => expect(saved).toHaveBeenCalled());
    expect(load).toHaveBeenCalledTimes(1);
    const [path, options] = load.mock.calls[0];
    expect(path).toBe('/recurring-expenses');
    expect(options.headers['Idempotency-Key']).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(JSON.parse(options.body)).toEqual({ account_id: 'offline', amount_minor: -12345, description: 'Synthetic utility', category_id: 'utilities', spend_type: 'exceptional', start_date: '2024-01-31', end_date: '2025-12-31' });
  });
  it('preserves the request key and user input after failure, but uses a new key for changed details', async () => {
    const load = vi.fn().mockRejectedValue(new Error('Synthetic network failure'));
    render(<ManualTransactionForm accounts={accounts} categories={categories} load={load} onSaved={vi.fn()}/>);
    fill(); fireEvent.click(screen.getByLabelText('Repeat monthly'));
    fireEvent.click(screen.getByRole('button', { name: 'Add monthly payment' }));
    await screen.findByRole('alert');
    expect((screen.getByLabelText('Description') as HTMLInputElement).value).toBe('Synthetic utility');
    fireEvent.click(screen.getByRole('button', { name: 'Add monthly payment' }));
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    await screen.findByRole('alert');
    expect(load.mock.calls[0][1].headers['Idempotency-Key']).toBe(load.mock.calls[1][1].headers['Idempotency-Key']);
    fireEvent.change(screen.getByLabelText('Amount (USD)'), { target: { value: '100' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add monthly payment' }));
    await waitFor(() => expect(load).toHaveBeenCalledTimes(3));
    expect(load.mock.calls[2][1].headers['Idempotency-Key']).not.toBe(load.mock.calls[1][1].headers['Idempotency-Key']);
  });
  it('turns off monthly recurrence when switching to income, refunds, transfers or interest', () => {
    render(<ManualTransactionForm accounts={accounts} categories={categories} load={vi.fn()} onSaved={vi.fn()}/>);
    for (const kind of ['income', 'refund', 'transfer', 'interest']) {
      fireEvent.click(screen.getByLabelText('Repeat monthly'));
      fireEvent.change(screen.getByLabelText('Type'), { target: { value: kind } });
      expect(screen.queryByLabelText('Repeat monthly')).toBeNull();
      expect(screen.getByRole('button', { name: 'Add transaction' })).toBeTruthy();
      fireEvent.change(screen.getByLabelText('Type'), { target: { value: 'expense' } });
      expect((screen.getByLabelText('Repeat monthly') as HTMLInputElement).checked).toBe(false);
    }
  });
  it('creates an unconnected manual account and selects it without any Plaid call', async () => {
    const load = vi.fn().mockResolvedValue({ data: { id: 'new', name: 'Other account', owner: 'Household', kind: 'other' } });
    render(<ManualTransactionForm accounts={accounts} categories={categories} load={load} onSaved={vi.fn()}/>);
    fireEvent.change(screen.getByLabelText('Account'), { target: { value: '__new__' } });
    expect((screen.getByRole('button', { name: 'Add transaction' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Manual account name'), { target: { value: 'Other account' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));
    await waitFor(() => expect((screen.getByLabelText('Account') as HTMLSelectElement).value).toBe('new'));
    expect(load).toHaveBeenCalledTimes(1);
    expect(load.mock.calls[0][0]).toBe('/accounts');
    expect(JSON.parse(load.mock.calls[0][1].body)).toEqual({ name: 'Other account', owner: 'Household', kind: 'other' });
  });
  it('supports both outgoing (negative) and incoming (positive) manual transfers', async () => {
    const load = vi.fn().mockResolvedValue({ data: {} }), saved = vi.fn().mockResolvedValue(undefined);
    render(<ManualTransactionForm accounts={accounts} categories={categories} load={load} onSaved={saved}/>);
    fireEvent.change(screen.getByLabelText('Type'), { target: { value: 'transfer' } });
    fireEvent.change(screen.getByLabelText('Amount (USD)'), { target: { value: '50.00' } });
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Card payment out' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add transaction' }));
    await waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    expect(JSON.parse(load.mock.calls[0][1].body).amount_minor).toBe(-5000);
    fireEvent.change(screen.getByLabelText('Transfer direction'), { target: { value: 'inflow' } });
    fireEvent.change(screen.getByLabelText('Amount (USD)'), { target: { value: '50.00' } });
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Card payment in' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add transaction' }));
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    expect(JSON.parse(load.mock.calls[1][1].body).amount_minor).toBe(5000);
  });
});

describe('monthly payment management', () => {
  it('edits only the future template and sends optimistic version plus exact cents', async () => {
    const load = vi.fn().mockResolvedValue({ data: [row] }), saved = vi.fn().mockResolvedValue(undefined);
    render(<RecurringExpenses categories={categories} revision={0} load={load} onSaved={saved}/>);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit payment' }));
    const form = screen.getByRole('form', { name: 'Edit Synthetic utility' });
    fireEvent.change(within(form).getByLabelText('Monthly amount (USD)'), { target: { value: '99.99' } });
    fireEvent.change(within(form).getByLabelText('Payment spending type'), { target: { value: 'exceptional' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save future payments' }));
    await waitFor(() => expect(saved).toHaveBeenCalled());
    const write = load.mock.calls.find(call => call[1]?.method === 'PATCH')!;
    expect(write[0]).toBe('/recurring-expenses/schedule');
    expect(JSON.parse(write[1].body)).toEqual({ expected_version: 3, amount_minor: -9999, description: row.description, category_id: 'utilities', spend_type: 'exceptional', end_date: null });
    expect(load.mock.calls.some(call => call[0].startsWith('/transactions'))).toBe(false);
  });
  it('confirms stopping and preserves the payment when cancelled', async () => {
    const load = vi.fn().mockResolvedValue({ data: [row] }), saved = vi.fn().mockResolvedValue(undefined);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(<RecurringExpenses categories={categories} revision={0} load={load} onSaved={saved}/>);
    const stop = await screen.findByRole('button', { name: 'Stop payment' });
    fireEvent.click(stop);
    expect(load.mock.calls.some(call => call[1]?.method === 'PATCH')).toBe(false);
    confirm.mockReturnValue(true);
    fireEvent.click(stop);
    await waitFor(() => expect(saved).toHaveBeenCalled());
    const write = load.mock.calls.find(call => call[1]?.method === 'PATCH')!;
    expect(JSON.parse(write[1].body)).toEqual({ expected_version: 3, active: false });
  });
  it('shows fetch errors without treating them as an empty schedule list', async () => {
    const load = vi.fn().mockRejectedValue(new Error('Synthetic unavailable'));
    render(<RecurringExpenses categories={categories} revision={0} load={load} onSaved={vi.fn()}/>);
    expect((await screen.findByRole('alert')).textContent).toContain('Synthetic unavailable');
    expect(screen.queryByText('No monthly payments yet.')).toBeNull();
    load.mockResolvedValue({ data: [row] });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh payments' }));
    await screen.findByRole('button', { name: 'Edit payment' });
  });
});
