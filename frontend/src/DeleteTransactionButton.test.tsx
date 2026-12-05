// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import DeleteTransactionButton from './DeleteTransactionButton';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const manual = { id: 'manual', description: 'Synthetic purchase', can_delete: true, recurring_id: null };

it('does not offer deletion for protected transactions', () => {
  render(<DeleteTransactionButton transaction={{ ...manual, can_delete: false }} onDelete={vi.fn()}/>);
  expect(screen.queryByRole('button')).toBeNull();
});

it('requires confirmation and only deletes the selected manual transaction', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const remove = vi.fn().mockResolvedValue(undefined);
  render(<DeleteTransactionButton transaction={manual} onDelete={remove}/>);
  const button = screen.getByRole('button', { name: 'Delete transaction: Synthetic purchase' });
  fireEvent.click(button);
  expect(remove).not.toHaveBeenCalled();
  confirm.mockReturnValue(true);
  fireEvent.click(button);
  await waitFor(() => expect(remove).toHaveBeenCalledWith(manual));
  expect(confirm.mock.calls.at(-1)?.[0]).toContain('spending/income totals');
});

it('warns that deleting a recurring occurrence leaves its schedule and future payments unchanged', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
  const remove = vi.fn().mockResolvedValue(undefined);
  render(<DeleteTransactionButton transaction={{ ...manual, recurring_id: 'schedule' }} onDelete={remove}/>);
  fireEvent.click(screen.getByRole('button'));
  await waitFor(() => expect(remove).toHaveBeenCalledTimes(1));
  expect(confirm.mock.calls[0][0]).toContain('Only this payment');
  expect(confirm.mock.calls[0][0]).toContain('schedule and future payments will not change');
});

it('disables deletion while pending, shows failure without hiding the row, and allows retry', async () => {
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  let reject!: (error: Error) => void;
  const remove = vi.fn().mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail; }));
  render(<DeleteTransactionButton transaction={manual} onDelete={remove}/>);
  fireEvent.click(screen.getByRole('button'));
  expect((screen.getByRole('button') as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button'));
  expect(remove).toHaveBeenCalledTimes(1);
  reject(new Error('Synthetic deletion failed'));
  expect((await screen.findByRole('alert')).textContent).toBe('Synthetic deletion failed');
  expect((screen.getByRole('button') as HTMLButtonElement).disabled).toBe(false);
  remove.mockResolvedValueOnce(undefined);
  fireEvent.click(screen.getByRole('button'));
  await waitFor(() => expect(remove).toHaveBeenCalledTimes(2));
});
