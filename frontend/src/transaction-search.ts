export type SearchableTransaction = {
  merchant?: string | null; description: string; account_name: string; category: string;
  purchase_date: string; kind: string; spend_type: string; amount_minor: number;
};
export function filterTransactions<T extends SearchableTransaction>(rows: T[], query: string): T[] {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return rows;
  return rows.filter(row => {
    const searchable = [row.merchant, row.description, row.account_name, row.category, row.purchase_date,
      row.kind, row.spend_type, (row.amount_minor / 100).toFixed(2)]
      .filter(Boolean).join(' ').toLocaleLowerCase();
    return terms.every(term => searchable.includes(term));
  });
}
