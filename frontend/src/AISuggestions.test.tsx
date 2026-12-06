// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import AISuggestions, { type AISuggestionItem } from './AISuggestions';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const categories = [
  { id: 'dining', name: 'Dining' },
  { id: 'gifts', name: 'Gifts' },
  { id: 'subscriptions', name: 'Subscriptions' },
];

const suggestion = (overrides: Partial<AISuggestionItem> = {}): AISuggestionItem => ({
  id: 'sug-1',
  name: 'Runway Pro Plan',
  pattern: '.*runway\\s+pro\\s+plan.*',
  category_id: 'subscriptions',
  category: 'Subscriptions',
  spend_type: 'regular',
  kind: null,
  rationale: 'Runway AI video Pro subscription.',
  confidence: 'high',
  source_model: 'scheduled-agent',
  status: 'pending',
  created_at: '2026-12-05T20:00:00Z',
  match_uncategorized_count: 1,
  match_same_category_count: 0,
  conflict_count: 0,
  sample_transactions: [{
    id: 'tx-1', purchase_date: '2026-10-29', amount_minor: -3500,
    description: 'RUNWAY PRO PLAN', merchant: 'Runway', account_name: 'Amex', category: 'Uncategorized',
  }],
  ...overrides,
});

it('displays rationale, sample transactions, lets the owner edit category, and approves with auto-apply', async () => {
  const load = vi.fn().mockImplementation((path: string) => {
    if (path.startsWith('/ai-suggestions?')) return Promise.resolve({ data: [suggestion()] });
    if (path.endsWith('/approve')) return Promise.resolve({ data: { suggestion_id: 'sug-1', rule_id: 'r-1', changed: 1 } });
    return Promise.resolve({ data: [] });
  });
  const onChanged = vi.fn().mockResolvedValue(undefined);
  render(<AISuggestions categories={categories} load={load} revision={0} onChanged={onChanged}/>);

  await screen.findByText('Runway Pro Plan');
  expect(screen.getByText('Runway AI video Pro subscription.')).toBeTruthy();
  expect(screen.getByText(/Matches 1 uncategorized/)).toBeTruthy();
  expect(screen.getByText('-$35.00')).toBeTruthy();

  fireEvent.change(screen.getByLabelText('Category'), { target: { value: 'gifts' } });
  fireEvent.click(screen.getByRole('button', { name: 'Approve & apply' }));

  await waitFor(() => expect(onChanged).toHaveBeenCalledWith(expect.stringContaining('updated 1 transaction')));
  const approveCall = load.mock.calls.find(c => c[0] === '/ai-suggestions/sug-1/approve')!;
  expect(JSON.parse(approveCall[1].body)).toMatchObject({ category_id: 'gifts', name: 'Runway Pro Plan' });
});

it('dismisses a suggestion cleanly', async () => {
  const load = vi.fn().mockImplementation((path: string) => {
    if (path.startsWith('/ai-suggestions?')) return Promise.resolve({ data: [suggestion()] });
    return Promise.resolve({ data: { dismissed: true } });
  });
  const onChanged = vi.fn().mockResolvedValue(undefined);
  render(<AISuggestions categories={categories} load={load} revision={0} onChanged={onChanged}/>);

  await screen.findByText('Runway Pro Plan');
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
  await waitFor(() => expect(onChanged).toHaveBeenCalledWith(expect.stringContaining('Dismissed')));
  expect(load).toHaveBeenCalledWith('/ai-suggestions/sug-1/dismiss', { method: 'POST', body: '{}' });
});

it('supports approving all pending suggestions with confirmation and conflict indicator', async () => {
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  const load = vi.fn().mockImplementation((path: string) => {
    if (path.startsWith('/ai-suggestions?')) {
      return Promise.resolve({ data: [suggestion(), suggestion({ id: 'sug-2', name: 'Cafe', conflict_count: 2 })] });
    }
    return Promise.resolve({ data: { approved: 2, changed: 4 } });
  });
  const onChanged = vi.fn().mockResolvedValue(undefined);
  render(<AISuggestions categories={categories} load={load} revision={0} onChanged={onChanged}/>);

  await screen.findByText('2 conflicts');
  fireEvent.click(screen.getByRole('button', { name: 'Approve all (2)' }));
  await waitFor(() => expect(onChanged).toHaveBeenCalledWith(expect.stringContaining('Approved 2 rules')));
  expect(load).toHaveBeenCalledWith('/ai-suggestions/approve-all', { method: 'POST', body: '{}' });
});

it('shows recoverable error on fetch failure instead of empty message', async () => {
  const load = vi.fn().mockRejectedValueOnce(new Error('Backend unavailable')).mockResolvedValue({ data: [] });
  render(<AISuggestions categories={categories} load={load} revision={0} onChanged={vi.fn()}/>);
  expect((await screen.findByRole('alert')).textContent).toContain('Backend unavailable');
  expect(screen.queryByText(/No pending rule suggestions/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await screen.findByText(/No pending rule suggestions/);
});
