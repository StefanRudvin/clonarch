import { describe, expect, it } from 'vitest';
import { filterTransactions } from './transaction-search';
const rows = [
  { id: '1', merchant: 'Trader Joe’s', description: 'Market 0184', account_name: 'Visa', category: 'Groceries', purchase_date: '2026-10-12', kind: 'expense', spend_type: 'regular', amount_minor: -5421 },
  { id: '2', merchant: null, description: 'Monthly internet', account_name: 'Checking', category: 'Utilities', purchase_date: '2026-10-02', kind: 'expense', spend_type: 'regular', amount_minor: -8999 },
];
describe('transaction search', () => {
  it('matches merchant, description, account, category, date, kind and amount case-insensitively', () => {
    expect(filterTransactions(rows, 'TRADER joe').map(row => row.id)).toEqual(['1']);
    expect(filterTransactions(rows, 'monthly checking').map(row => row.id)).toEqual(['2']);
    expect(filterTransactions(rows, 'utilities 89.99').map(row => row.id)).toEqual(['2']);
    expect(filterTransactions(rows, '2026-10-12 expense').map(row => row.id)).toEqual(['1']);
  });
  it('returns all rows for blank search and requires every search term to match', () => {
    expect(filterTransactions(rows, '  ')).toEqual(rows);
    expect(filterTransactions(rows, 'trader utilities')).toEqual([]);
  });
});
