import React, { useEffect, useMemo, useState } from 'react';
import TransactionList, { type Tx } from './TransactionList';
import TransactionInspector from './TransactionInspector';
import { filterTransactions } from './transaction-search';
import { categoryColor, monthLabel } from './trends';
import type { ApiLoader, Category } from './types';

type SearchMode = 'text' | 'regex';
type Scope = 'month' | 'all';
type SortMode = 'date' | 'amount';

type AllSearchCriteria = {
  query: string;
  mode: SearchMode;
  offset: number;
  hide_non_expenses: boolean;
  uncategorized: boolean;
};

type AllSearchResult = {
  items: Tx[];
  total: number;
  offset: number;
  limit: number;
};

export type TransactionsViewProps = {
  month: string;
  transactions: Tx[];
  categories: Category[];
  categoryColors?: Map<string, string>;
  load: ApiLoader;
  revision: number;
  onUpdate: (tx: Tx, patch: object) => Promise<any>;
  onDelete: (tx: Tx) => Promise<void>;
  onSaveAllocation: (tx: Tx, startMonth: string, months: number) => Promise<void>;
  onRemoveAllocation: (tx: Tx) => Promise<void>;
  onCreateRuleFromTx: (tx: Tx) => Promise<void>;
  onRefresh?: () => void | Promise<void>;
  onAllocate?: (tx: Tx) => void;
  hideNonExpenses?: boolean;
  setHideNonExpenses?: (value: boolean) => void;
  expensesOnly?: boolean;
  setExpensesOnly?: (value: boolean) => void;
  onlyUncategorized?: boolean;
  setOnlyUncategorized?: (value: boolean) => void;
  initialScope?: Scope;
  initialOnlyUncategorized?: boolean;
  jumpNonce?: number;
  refreshOnMutation?: boolean;
};

const PAGE_SIZE = 50;

export default function TransactionsView({
  month,
  transactions,
  categories,
  categoryColors,
  load,
  revision,
  onUpdate,
  onDelete,
  onSaveAllocation,
  onRemoveAllocation,
  onCreateRuleFromTx,
  onRefresh,
  onAllocate,
  hideNonExpenses: hideNonExpensesProp,
  setHideNonExpenses: setHideNonExpensesProp,
  expensesOnly: expensesOnlyProp,
  setExpensesOnly: setExpensesOnlyProp,
  onlyUncategorized: onlyUncategorizedProp,
  setOnlyUncategorized: setOnlyUncategorizedProp,
  initialScope = 'month',
  initialOnlyUncategorized,
  jumpNonce,
  refreshOnMutation = true,
}: TransactionsViewProps) {
  const [scope, setScope] = useState<Scope>(initialScope);
  const [query, setQuery] = useState('');
  const [mode, setMode] = useState<SearchMode>('text');
  const [sort, setSort] = useState<SortMode>('date');
  const [amountDir, setAmountDir] = useState<'desc' | 'asc'>('asc');

  const [localHideNonExpenses, setLocalHideNonExpenses] = useState(false);
  const [localExpensesOnly, setLocalExpensesOnly] = useState(false);
  const [localOnlyUncategorized, setLocalOnlyUncategorized] = useState(
    Boolean(initialOnlyUncategorized),
  );

  const hideNonExpenses = hideNonExpensesProp ?? localHideNonExpenses;
  const expensesOnly = expensesOnlyProp ?? localExpensesOnly;
  const onlyUncategorized = onlyUncategorizedProp ?? localOnlyUncategorized;

  const updateHideNonExpenses = (value: boolean) => {
    setLocalHideNonExpenses(value);
    setHideNonExpensesProp?.(value);
    setAllCriteria(prev => ({ ...prev, offset: 0, hide_non_expenses: value }));
  };

  const updateExpensesOnly = (value: boolean) => {
    setLocalExpensesOnly(value);
    setExpensesOnlyProp?.(value);
  };

  const updateOnlyUncategorized = (value: boolean) => {
    setLocalOnlyUncategorized(value);
    setOnlyUncategorizedProp?.(value);
    setAllCriteria(prev => ({ ...prev, offset: 0, uncategorized: value }));
  };

  const [allCriteria, setAllCriteria] = useState<AllSearchCriteria>({
    query: '',
    mode: 'text',
    offset: 0,
    hide_non_expenses: hideNonExpenses,
    uncategorized: onlyUncategorized,
  });
  const [searchResult, setSearchResult] = useState<AllSearchResult | null>(null);
  const [searchError, setSearchError] = useState('');
  const [searchBusy, setSearchBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedFallback, setSelectedFallback] = useState<Tx | null>(null);

  useEffect(() => {
    setScope(initialScope);
    if (typeof initialOnlyUncategorized === 'boolean') {
      setLocalOnlyUncategorized(initialOnlyUncategorized);
      setOnlyUncategorizedProp?.(initialOnlyUncategorized);
      setAllCriteria(prev => ({
        ...prev,
        offset: 0,
        uncategorized: initialOnlyUncategorized,
      }));
    }
  }, [initialScope, initialOnlyUncategorized, jumpNonce]);

  useEffect(() => {
    setAllCriteria(prev => {
      if (
        prev.hide_non_expenses === hideNonExpenses &&
        prev.uncategorized === onlyUncategorized
      ) {
        return prev;
      }
      return {
        ...prev,
        offset: 0,
        hide_non_expenses: hideNonExpenses,
        uncategorized: onlyUncategorized,
      };
    });
  }, [hideNonExpenses, onlyUncategorized]);

  useEffect(() => {
    if (scope !== 'all') return;
    const controller = new AbortController();
    setSearchBusy(true);
    setSearchError('');
    load('/transactions/search', {
      method: 'POST',
      signal: controller.signal,
      body: JSON.stringify({ ...allCriteria, limit: PAGE_SIZE }),
    })
      .then(response => {
        if (controller.signal.aborted) return;
        const data = response.data as AllSearchResult;
        if (allCriteria.offset > 0 && allCriteria.offset >= data.total) {
          setAllCriteria(previous => ({
            ...previous,
            offset: Math.floor(Math.max(0, data.total - 1) / PAGE_SIZE) * PAGE_SIZE,
          }));
        } else {
          setSearchResult(data);
        }
      })
      .catch(e => {
        if (!controller.signal.aborted) {
          setSearchResult(null);
          setSearchError((e as Error).message);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setSearchBusy(false);
      });
    return () => controller.abort();
  }, [scope, allCriteria, load, revision, attempt]);

  const categoriesById = useMemo(
    () => new Map(categories.map(category => [category.id, category.name])),
    [categories],
  );

  const resolvedCategoryColors = useMemo(() => {
    if (categoryColors) return categoryColors;
    return new Map(categories.map((category, index) => [category.id, categoryColor(index)]));
  }, [categories, categoryColors]);

  const monthRows = useMemo(() => {
    const searched = filterTransactions(transactions, query);
    const filtered = searched.filter(
      tx =>
        (!hideNonExpenses || !['transfer', 'income', 'interest'].includes(tx.kind)) &&
        (!expensesOnly || tx.kind === 'expense') &&
        (!onlyUncategorized || !tx.category_id),
    );
    const copy = [...filtered];
    if (sort === 'amount') {
      copy.sort((a, b) =>
        amountDir === 'asc' ? a.amount_minor - b.amount_minor : b.amount_minor - a.amount_minor,
      );
    } else {
      copy.sort((a, b) => b.purchase_date.localeCompare(a.purchase_date));
    }
    return copy;
  }, [transactions, query, hideNonExpenses, expensesOnly, onlyUncategorized, sort, amountDir]);

  const liveSelectedTx = useMemo(() => {
    if (!selectedId) return null;
    if (scope === 'all') {
      return (
        searchResult?.items.find(tx => tx.id === selectedId) ??
        transactions.find(tx => tx.id === selectedId) ??
        null
      );
    }
    return (
      transactions.find(tx => tx.id === selectedId) ??
      searchResult?.items.find(tx => tx.id === selectedId) ??
      null
    );
  }, [selectedId, scope, searchResult, transactions]);

  useEffect(() => {
    if (scope === 'month') {
      setSelectedId(null);
      setSelectedFallback(null);
    }
  }, [month]);

  useEffect(() => {
    if (liveSelectedTx) {
      setSelectedFallback(liveSelectedTx);
    }
  }, [liveSelectedTx]);

  const inspectorTx = selectedId ? (liveSelectedTx ?? selectedFallback) : null;

  function switchScope(nextScope: Scope) {
    if (nextScope === scope) return;
    setScope(nextScope);
    if (nextScope === 'all') {
      setAllCriteria({
        query,
        mode,
        offset: 0,
        hide_non_expenses: hideNonExpenses,
        uncategorized: onlyUncategorized,
      });
    } else if (mode === 'regex') {
      setMode('text');
    }
  }

  function handleModeChange(nextMode: SearchMode) {
    setMode(nextMode);
    if (nextMode === 'regex' && scope === 'month') {
      setScope('all');
      setAllCriteria({
        query,
        mode: 'regex',
        offset: 0,
        hide_non_expenses: hideNonExpenses,
        uncategorized: onlyUncategorized,
      });
    } else if (scope === 'all') {
      setAllCriteria(previous => ({ ...previous, query, mode: nextMode, offset: 0 }));
    }
  }

  function handleSearchSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (scope === 'all') {
      setAllCriteria(previous => ({ ...previous, query, mode, offset: 0 }));
    }
  }

  function selectTransaction(tx: Tx) {
    setSelectedId(tx.id);
    setSelectedFallback(tx);
  }

  function closeInspector() {
    setSelectedId(null);
    setSelectedFallback(null);
  }

  async function handleUpdate(tx: Tx, patch: object) {
    const updated = (await onUpdate(tx, patch)) as Tx | undefined;
    if (selectedId === tx.id) {
      const nextTx = updated ?? ({ ...tx, ...patch } as Tx);
      if (
        scope === 'month' &&
        typeof nextTx.purchase_date === 'string' &&
        nextTx.purchase_date.slice(0, 7) !== month
      ) {
        closeInspector();
      } else {
        setSelectedFallback(prev =>
          updated ? updated : prev && prev.id === tx.id ? { ...prev, ...patch } : prev,
        );
      }
    }
    if (scope === 'all' && refreshOnMutation) {
      setAttempt(v => v + 1);
    }
  }

  async function handleDelete(tx: Tx) {
    await onDelete(tx);
    if (selectedId === tx.id) {
      closeInspector();
    }
    if (scope === 'all' && refreshOnMutation) {
      setAttempt(v => v + 1);
    }
  }

  async function handleSaveAllocation(tx: Tx, startMonth: string, months: number) {
    await onSaveAllocation(tx, startMonth, months);
    if (scope === 'all' && refreshOnMutation) {
      setAttempt(v => v + 1);
    }
  }

  async function handleRemoveAllocation(tx: Tx) {
    await onRemoveAllocation(tx);
    if (scope === 'all' && refreshOnMutation) {
      setAttempt(v => v + 1);
    }
  }

  async function handleCreateRuleFromTx(tx: Tx) {
    await onCreateRuleFromTx(tx);
    if (scope === 'all' && refreshOnMutation) {
      setAttempt(v => v + 1);
    }
  }

  const formattedMonth = monthLabel(month);

  return (
    <section className="panel transactions-view" aria-label="Transactions workspace">
      <div className="panel-head">
        <div>
          <h2>Transactions</h2>
          <p>
            {scope === 'month'
              ? `${month} · expenses, refunds, income, transfers and interest`
              : 'All months · posted records only · newest purchase date first'}
          </p>
        </div>
        <div className="tx-head-actions">
          <div className="segmented" role="group" aria-label="Transaction scope">
            <button
              type="button"
              className={scope === 'month' ? 'selected' : ''}
              aria-pressed={scope === 'month'}
              onClick={() => switchScope('month')}
            >
              This month ({formattedMonth})
            </button>
            <button
              type="button"
              className={scope === 'all' ? 'selected' : ''}
              aria-pressed={scope === 'all'}
              onClick={() => switchScope('all')}
            >
              All months
            </button>
          </div>
          {scope === 'all' ? (
            <button
              type="button"
              className="text-button"
              onClick={() => setAttempt(v => v + 1)}
            >
              Refresh results
            </button>
          ) : (
            onRefresh && (
              <button type="button" className="text-button" onClick={() => void onRefresh()}>
                Refresh
              </button>
            )
          )}
        </div>
      </div>

      <div className="tx-toolbar">
        <form className="tx-search-form" onSubmit={handleSearchSubmit}>
          <label className="transaction-search">
            <span className="sr-only">Search transactions</span>
            <input
              type="search"
              aria-label="Search transactions"
              maxLength={512}
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder={
                scope === 'all'
                  ? 'Search all months: merchant, description, category, account, date or amount…'
                  : 'Search merchant, description, account, category…'
              }
              aria-describedby={scope === 'all' ? 'tx-search-help' : undefined}
            />
          </label>
          <select
            aria-label="Match mode"
            className="tx-mode-select"
            value={mode}
            onChange={e => handleModeChange(e.target.value as SearchMode)}
          >
            <option value="text">Plain text</option>
            <option value="regex">Regex (RE2)</option>
          </select>
          {scope === 'all' && (
            <button className="primary" type="submit">
              Search
            </button>
          )}
        </form>

        {scope === 'all' && (
          <p className="tiny" id="tx-search-help">
            Case-insensitive. Plain text requires every word; regex matches within any searchable
            field (e.g. <code>cava|marshall</code>). Empty search shows all posted transactions.
          </p>
        )}

        <div className="tx-filter-bar">
          <div className="tx-filter-chips">
            <label className={`filter-chip${onlyUncategorized ? ' is-active' : ''}`}>
              <input
                type="checkbox"
                checked={onlyUncategorized}
                onChange={e => updateOnlyUncategorized(e.target.checked)}
              />
              Only uncategorized
            </label>
            <label className={`filter-chip${hideNonExpenses ? ' is-active' : ''}`}>
              <input
                type="checkbox"
                checked={hideNonExpenses}
                onChange={e => updateHideNonExpenses(e.target.checked)}
              />
              Hide transfers, income &amp; interest
            </label>
            {scope === 'month' && (
              <label className={`filter-chip${expensesOnly ? ' is-active' : ''}`}>
                <input
                  type="checkbox"
                  checked={expensesOnly}
                  onChange={e => updateExpensesOnly(e.target.checked)}
                />
                Expenses only
              </label>
            )}
          </div>

          {scope === 'month' && (
            <div className="segmented tx-sort-control" role="group" aria-label="Sort transactions">
              <button
                type="button"
                className={sort === 'date' ? 'selected' : ''}
                aria-pressed={sort === 'date'}
                onClick={() => setSort('date')}
              >
                Date
              </button>
              <button
                type="button"
                className={sort === 'amount' ? 'selected' : ''}
                aria-pressed={sort === 'amount'}
                onClick={() => {
                  if (sort === 'amount') {
                    setAmountDir(d => (d === 'asc' ? 'desc' : 'asc'));
                  } else {
                    setSort('amount');
                  }
                }}
              >
                Amount {amountDir === 'asc' ? '↑' : '↓'}
              </button>
            </div>
          )}
        </div>
      </div>

      {scope === 'month' ? (
        <>
          {transactions.length >= 250 && (
            <div className="info">
              Showing the first 250 transactions for this month.{' '}
              <button
                type="button"
                className="text-button"
                onClick={() => switchScope('all')}
              >
                Switch to All months
              </button>{' '}
              to browse all matching records.
            </div>
          )}
          <TransactionList
            rows={monthRows}
            categories={categoriesById}
            categoryColors={resolvedCategoryColors}
            onUpdate={handleUpdate}
            onAllocate={onAllocate ?? selectTransaction}
            onDelete={handleDelete}
            onSelect={selectTransaction}
            selectedId={selectedId}
            compactControls
            groupByDate={sort === 'date'}
            showFilters={false}
          />
        </>
      ) : (
        <div aria-busy={searchBusy}>
          {searchBusy && !searchResult && (
            <div className="empty" role="status">
              Searching all months…
            </div>
          )}
          {searchError && (
            <div className="error-text" role="alert">
              {searchError}{' '}
              <button
                type="button"
                className="text-button"
                onClick={() => setAttempt(v => v + 1)}
              >
                Retry search
              </button>
            </div>
          )}
          {searchResult && (
            <>
              <p className="search-count" role="status">
                {searchResult.total
                  ? `Showing ${searchResult.offset + 1}–${Math.min(
                      searchResult.offset + searchResult.items.length,
                      searchResult.total,
                    )} of ${searchResult.total} matches`
                  : 'No matching transactions'}{' '}
                · all months{searchBusy ? ' · Updating…' : ''}
              </p>
              <TransactionList
                rows={searchResult.items}
                categories={categoriesById}
                categoryColors={resolvedCategoryColors}
                onUpdate={handleUpdate}
                onAllocate={onAllocate ?? selectTransaction}
                onDelete={handleDelete}
                onSelect={selectTransaction}
                selectedId={selectedId}
                compactControls
                showFilters={false}
                showYear
                emptyMessage="No transactions match this search. Try a different keyword, pattern or filter."
              />
            </>
          )}
          <nav className="search-pagination" aria-label="Search result pages">
            <button
              type="button"
              className="secondary"
              disabled={searchBusy || !searchResult || allCriteria.offset === 0}
              onClick={() =>
                setAllCriteria(previous => ({
                  ...previous,
                  offset: Math.max(0, previous.offset - PAGE_SIZE),
                }))
              }
            >
              Previous page
            </button>
            <span>
              {searchResult
                ? `Page ${Math.floor(allCriteria.offset / PAGE_SIZE) + 1} of ${Math.max(
                    1,
                    Math.ceil(searchResult.total / PAGE_SIZE),
                  )}`
                : ''}
            </span>
            <button
              type="button"
              className="secondary"
              disabled={
                searchBusy || !searchResult || allCriteria.offset + PAGE_SIZE >= searchResult.total
              }
              onClick={() =>
                setAllCriteria(previous => ({
                  ...previous,
                  offset: previous.offset + PAGE_SIZE,
                }))
              }
            >
              Next page
            </button>
          </nav>
        </div>
      )}

      <TransactionInspector
        transaction={inspectorTx}
        categories={categories}
        onClose={closeInspector}
        onUpdate={handleUpdate}
        onDelete={handleDelete}
        onSaveAllocation={handleSaveAllocation}
        onRemoveAllocation={handleRemoveAllocation}
        onCreateRuleFromTx={handleCreateRuleFromTx}
      />
    </section>
  );
}
