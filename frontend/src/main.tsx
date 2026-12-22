import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './style.css';
import './theme.css';
import { applyTheme, readTheme, saveTheme, type Theme } from './theme';
import { type Tx } from './TransactionList';
import TransactionInspector from './TransactionInspector';
import TransactionsView from './TransactionsView';
import OverviewView from './OverviewView';
import BudgetView from './BudgetView';
import InsightsView, { type InsightsSubTab } from './InsightsView';
import RulesHub from './RulesHub';
import AccountsView from './AccountsView';
import TrendItemsDialog from './TrendItemsDialog';
import Toast from './Toast';
import { ManualTransactionForm } from './ManualTransactions';
import { categoryColor, defaultFilters, type TrendFilters } from './trends';
import {
  AccountsIcon,
  BudgetIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CloseIcon,
  InsightsIcon,
  OverviewIcon,
  PlusIcon,
  RulesIcon,
  TransactionsIcon,
} from './Icons';
import type { Account, Basis, Category, NavSection, ToastAction, ToastState } from './types';

declare global {
  interface Window {
    Plaid?: { create: (config: any) => { open: () => void } };
  }
}

let csrf = '';
export function resetClientState() {
  csrf = '';
  if (typeof window !== 'undefined' && window.history?.replaceState) {
    try {
      window.history.replaceState(null, '', '/');
    } catch {
      // Ignore restricted history environments.
    }
  }
}

async function api(path: string, options: RequestInit = {}) {
  const headers = new Headers(options.headers || {});
  if (options.body && !(options.body instanceof FormData)) {
    headers.set('Content-Type', 'application/json');
  }
  if (options.method && !['GET', 'HEAD'].includes(options.method)) {
    headers.set('X-CSRF-Token', csrf);
  }
  const res = await fetch('/api/v1' + path, { ...options, headers, credentials: 'same-origin' });
  if (path === '/context') csrf = res.headers.get('X-CSRF-Token') || '';
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body?.error?.message || body?.detail || `Request failed (${res.status})`);
  }
  return res.status === 204 ? null : res.json();
}

const money = (minor: number) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 }).format(minor / 100);

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

const shiftMonth = (month: string, delta: number) => {
  const [y, m] = month.split('-').map(Number);
  const total = y * 12 + (m - 1) + delta;
  return `${String(Math.floor(total / 12)).padStart(4, '0')}-${String((total % 12) + 1).padStart(2, '0')}`;
};

const thisMonth = () => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(new Date());
  return `${parts.find(p => p.type === 'year')?.value}-${parts.find(p => p.type === 'month')?.value}`;
};

function deriveRulePattern(text: string): string {
  const collapsed = text.trim().replace(/\s+/g, ' ');
  const escaped = collapsed
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\d+/g, '\\d+')
    .replace(/ /g, '\\s+');
  return `.*${escaped.toLowerCase()}.*`.slice(0, 512);
}

type RouteState = {
  section: NavSection;
  insightsSubTab: InsightsSubTab;
  month: string;
  basis: Basis;
};

function readRouteState(fallbackMonth: string): RouteState {
  if (typeof window === 'undefined') {
    return { section: 'overview', insightsSubTab: 'breakdown', month: fallbackMonth, basis: 'actual' };
  }
  const pathname = window.location.pathname.replace(/\/+$/, '') || '/';
  const params = new URLSearchParams(window.location.search);
  const rawMonth = params.get('month') || '';
  const month = MONTH_RE.test(rawMonth) ? rawMonth : fallbackMonth;
  const rawBasis = params.get('basis');
  const basis: Basis = rawBasis === 'normalized' ? 'normalized' : 'actual';

  if (pathname === '/budget') {
    return { section: 'budget', insightsSubTab: 'breakdown', month, basis };
  }
  if (pathname === '/transactions' || pathname === '/search') {
    return { section: 'transactions', insightsSubTab: 'breakdown', month, basis };
  }
  if (pathname === '/insights/trends' || pathname === '/trends') {
    return { section: 'insights', insightsSubTab: 'trends', month, basis };
  }
  if (pathname === '/insights' || pathname === '/breakdown') {
    return { section: 'insights', insightsSubTab: 'breakdown', month, basis };
  }
  if (pathname === '/rules' || pathname === '/suggestions') {
    return { section: 'rules', insightsSubTab: 'breakdown', month, basis };
  }
  if (pathname === '/accounts') {
    return { section: 'accounts', insightsSubTab: 'breakdown', month, basis };
  }
  return { section: 'overview', insightsSubTab: 'breakdown', month, basis };
}

function buildRouteUrl(section: NavSection, insightsSubTab: InsightsSubTab, month: string, basis: Basis): string {
  const path =
    section === 'overview'
      ? '/'
      : section === 'insights'
        ? insightsSubTab === 'trends'
          ? '/insights/trends'
          : '/insights'
        : `/${section}`;
  const params = new URLSearchParams();
  params.set('month', month);
  if (basis === 'normalized') params.set('basis', 'normalized');
  return `${path}?${params.toString()}`;
}

function ThemeSegmented() {
  const [theme, setTheme] = useState<Theme>(readTheme);

  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const update = () => applyTheme(theme, media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, [theme]);

  function choose(next: Theme) {
    saveTheme(next);
    setTheme(next);
  }

  return (
    <div className="theme-segmented" role="group" aria-label="Color theme">
      {(['system', 'light', 'dark'] as const).map(option => (
        <button
          key={option}
          type="button"
          className={theme === option ? 'active' : undefined}
          aria-pressed={theme === option}
          onClick={() => choose(option)}
        >
          {option === 'system' ? 'Auto' : option[0].toUpperCase() + option.slice(1)}
        </button>
      ))}
    </div>
  );
}

const SECTION_TITLES: Record<NavSection, string> = {
  overview: 'Overview',
  budget: 'Budget',
  transactions: 'Transactions',
  insights: 'Insights',
  rules: 'Rules',
  accounts: 'Accounts & Data',
};

export function App() {
  const defaultMonth = useMemo(() => thisMonth(), []);
  const initialRoute = useMemo(() => readRouteState(defaultMonth), [defaultMonth]);

  const [section, setSection] = useState<NavSection>(initialRoute.section);
  const [insightsSubTab, setInsightsSubTab] = useState<InsightsSubTab>(initialRoute.insightsSubTab);
  const [month, setMonth] = useState<string>(initialRoute.month);
  const [basis, setBasis] = useState<Basis>(initialRoute.basis);

  const [reportRevision, setReportRevision] = useState(0);
  const [ready, setReady] = useState(false);
  const [loading, setLoading] = useState(true);

  const [accounts, setAccounts] = useState<Account[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [transactions, setTransactions] = useState<Tx[]>([]);
  const [report, setReport] = useState<any>(null);
  const [plaid, setPlaid] = useState<any>(null);
  const [aiPendingCount, setAiPendingCount] = useState(0);
  const [localPendingCount, setLocalPendingCount] = useState(0);

  // Shared transaction filters & jump state
  const [hideNonExpenses, setHideNonExpenses] = useState(false);
  const [expensesOnly, setExpensesOnly] = useState(false);
  const [onlyUncategorized, setOnlyUncategorized] = useState(false);
  const [txJump, setTxJump] = useState<{ scope: 'month' | 'all'; onlyUncat: boolean; nonce: number }>({
    scope: 'month',
    onlyUncat: false,
    nonce: 0,
  });

  // Modals, drawers & toasts
  const [overviewSelectedTxId, setOverviewSelectedTxId] = useState<string | null>(null);
  const [overviewDrilldown, setOverviewDrilldown] = useState<{
    month: string;
    categoryId: string;
    category: string;
    basis: Basis;
    filters: TrendFilters;
    color?: string;
    shareLabel?: string;
  } | null>(null);
  const [addModalOpen, setAddModalOpen] = useState(false);
  const [budgetEditorNonce, setBudgetEditorNonce] = useState(0);
  const [toast, setToast] = useState<ToastState | null>(null);

  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toastIdRef = useRef(0);
  const refreshAbortRef = useRef<AbortController | null>(null);

  const showToast = useCallback((message: string, actions?: ToastAction[]) => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    const id = ++toastIdRef.current;
    setToast({ id, message, actions });
    toastTimerRef.current = setTimeout(() => {
      setToast(current => (current?.id === id ? null : current));
    }, 7000);
  }, []);

  const dismissToast = useCallback(() => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast(null);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  // Sync URL navigation (Back / Forward support)
  const syncUrl = useCallback(
    (nextSection: NavSection, nextInsights: InsightsSubTab, nextMonth: string, nextBasis: Basis, push: boolean) => {
      if (typeof window === 'undefined' || !window.history) return;
      const nextUrl = buildRouteUrl(nextSection, nextInsights, nextMonth, nextBasis);
      const currentUrl = window.location.pathname + window.location.search;
      if (currentUrl === nextUrl) return;
      try {
        if (push) window.history.pushState(null, '', nextUrl);
        else window.history.replaceState(null, '', nextUrl);
      } catch {
        // Ignore restricted history environments.
      }
    },
    [],
  );

  useEffect(() => {
    const onPopState = () => {
      const next = readRouteState(defaultMonth);
      setSection(next.section);
      setInsightsSubTab(next.insightsSubTab);
      setMonth(next.month);
      setBasis(next.basis);
      setOverviewSelectedTxId(null);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [defaultMonth]);

  const navigateTo = useCallback(
    (nextSection: NavSection, nextInsights: InsightsSubTab = insightsSubTab) => {
      setSection(nextSection);
      setInsightsSubTab(nextInsights);
      setOverviewSelectedTxId(null);
      syncUrl(nextSection, nextInsights, month, basis, true);
    },
    [insightsSubTab, month, basis, syncUrl],
  );

  const changeMonth = useCallback(
    (nextMonth: string) => {
      if (!MONTH_RE.test(nextMonth)) return;
      setMonth(nextMonth);
      syncUrl(section, insightsSubTab, nextMonth, basis, false);
    },
    [section, insightsSubTab, basis, syncUrl],
  );

  const changeBasis = useCallback(
    (nextBasis: Basis) => {
      setBasis(nextBasis);
      syncUrl(section, insightsSubTab, month, nextBasis, false);
    },
    [section, insightsSubTab, month, syncUrl],
  );

  const refresh = useCallback(
    async (targetMonth: string = month) => {
      refreshAbortRef.current?.abort();
      const controller = new AbortController();
      refreshAbortRef.current = controller;
      try {
        const opts = { signal: controller.signal };
        const [a, c, t, r, p, aiSugg, localSugg] = await Promise.all([
          api('/accounts', opts),
          api('/categories', opts),
          api(`/transactions?month=${encodeURIComponent(targetMonth)}&limit=250`, opts),
          api(`/reports/monthly?month=${encodeURIComponent(targetMonth)}`, opts),
          api('/plaid/status', opts),
          api('/ai-suggestions?status=pending', opts).catch(() => ({ data: [] })),
          api('/rules/suggestions', opts).catch(() => ({ data: [] })),
        ]);
        if (controller.signal.aborted) return;
        setAccounts(a.data);
        setCategories(c.data);
        setTransactions(t.data);
        setReport(r.data);
        setPlaid(p.data);
        setAiPendingCount(Array.isArray(aiSugg.data) ? aiSugg.data.length : 0);
        setLocalPendingCount(Array.isArray(localSugg.data) ? localSugg.data.length : 0);
        setReportRevision(v => v + 1);
      } catch (e) {
        if (!controller.signal.aborted) showToast((e as Error).message);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    },
    [month, showToast],
  );

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        await api('/context');
      } catch (e) {
        if (!cancelled) showToast((e as Error).message);
      }
      if (!cancelled) setReady(true);
    })();
    return () => {
      cancelled = true;
      refreshAbortRef.current?.abort();
    };
  }, [showToast]);

  useEffect(() => {
    if (ready) void refresh(month);
  }, [month, ready, refresh]);

  // Escape closes Add Transaction modal
  useEffect(() => {
    if (!addModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setAddModalOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [addModalOpen]);

  const categoriesById = useMemo(() => new Map(categories.map(c => [c.id, c.name])), [categories]);
  const categoryColors = useMemo(
    () => new Map(categories.map((c, index) => [c.id, categoryColor(index)])),
    [categories],
  );

  const uncategorizedCount = useMemo(
    () => transactions.filter(tx => tx.kind === 'expense' && !tx.category_id).length,
    [transactions],
  );
  const rulesPendingTotal = aiPendingCount + localPendingCount;

  const overviewSelectedTx = useMemo(
    () => (overviewSelectedTxId ? transactions.find(t => t.id === overviewSelectedTxId) ?? null : null),
    [overviewSelectedTxId, transactions],
  );

  const handleMessageAndRefresh = useCallback(
    async (message: string) => {
      showToast(message);
      await refresh();
    },
    [refresh, showToast],
  );

  const createRuleFromTx = useCallback(
    async (tx: Tx, overridePatch?: { category_id?: string | null; spend_type?: string; kind?: string }) => {
      const sourceText = (tx.merchant || tx.description || '').trim();
      if (!sourceText) return;
      const categoryId = overridePatch && 'category_id' in overridePatch ? overridePatch.category_id : tx.category_id;
      const spendType = overridePatch?.spend_type || tx.spend_type || 'regular';
      const kind = overridePatch?.kind || null;
      const catName = categoryId ? categoriesById.get(categoryId) || 'Category' : 'Uncategorized';
      const name = `${sourceText} → ${catName}`.slice(0, 120);
      const pattern = deriveRulePattern(sourceText);
      try {
        const res = await api('/rules', {
          method: 'POST',
          body: JSON.stringify({
            name,
            pattern,
            category_id: categoryId || null,
            spend_type: spendType,
            kind,
            priority: 100,
          }),
        });
        window.dispatchEvent(new Event('clonarch-rules-changed'));
        const changed = res.data?.changed ?? 0;
        showToast(`Rule created for “${sourceText}” (${changed} updated).`);
        await refresh();
      } catch (e) {
        showToast((e as Error).message);
      }
    },
    [categoriesById, refresh, showToast],
  );

  const updateTx = useCallback(
    async (
      tx: Tx,
      patch: {
        category_id?: string | null;
        spend_type?: string;
        kind?: string;
        purchase_date?: string;
        reset_purchase_date?: boolean;
      },
    ): Promise<Tx | undefined> => {
      const res = await api(`/transactions/${encodeURIComponent(tx.id)}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      });
      const updatedTx = res?.data as Tx | undefined;

      const label = tx.merchant || tx.description;
      const undoPatch: Record<string, unknown> = {};
      if ('category_id' in patch) undoPatch.category_id = tx.category_id;
      if ('spend_type' in patch) undoPatch.spend_type = tx.spend_type;
      if ('kind' in patch) undoPatch.kind = tx.kind;
      if ('purchase_date' in patch) {
        if (tx.date_locked) {
          undoPatch.purchase_date = tx.purchase_date;
        } else {
          undoPatch.reset_purchase_date = true;
        }
      } else if (patch.reset_purchase_date && tx.date_locked) {
        undoPatch.purchase_date = tx.purchase_date;
      }

      let message = `Updated ${label}`;
      if ('category_id' in patch) {
        const catName = patch.category_id ? categoriesById.get(patch.category_id) || 'Category' : 'Uncategorized';
        message = `Updated ${label} → ${catName}`;
      } else if ('spend_type' in patch) {
        message = `Marked ${label} as ${patch.spend_type}`;
      } else if ('kind' in patch) {
        message = `Updated ${label} kind to ${patch.kind}`;
      } else if ('purchase_date' in patch && patch.purchase_date) {
        message = `Updated ${label} date → ${patch.purchase_date}`;
      } else if (patch.reset_purchase_date) {
        message = `Reset ${label} to original bank date${updatedTx?.purchase_date ? ` (${updatedTx.purchase_date})` : ''}`;
      }

      const actions: ToastAction[] = [];
      if ('category_id' in patch && patch.category_id) {
        actions.push({
          label: 'Create rule',
          variant: 'primary',
          onClick: () => createRuleFromTx(tx, patch),
        });
      }
      if (Object.keys(undoPatch).length > 0) {
        actions.push({
          label: 'Undo',
          variant: 'secondary',
          onClick: async () => {
            try {
              await api(`/transactions/${encodeURIComponent(tx.id)}`, {
                method: 'PATCH',
                body: JSON.stringify(undoPatch),
              });
              showToast(`Reverted change to ${label}`);
              await refresh();
            } catch (err) {
              showToast((err as Error).message);
            }
          },
        });
      }

      showToast(message, actions);
      await refresh();
      return updatedTx;
    },
    [categoriesById, createRuleFromTx, refresh, showToast],
  );

  const updateItemById = useCallback(
    async (itemId: string, patch: { category_id?: string | null; spend_type?: 'regular' | 'exceptional' }) => {
      await api(`/transactions/${encodeURIComponent(itemId)}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      });
      const catName =
        'category_id' in patch
          ? patch.category_id
            ? categoriesById.get(patch.category_id) || 'Category'
            : 'Uncategorized'
          : null;
      showToast(catName ? `Updated category → ${catName}` : `Marked as ${patch.spend_type}`);
      await refresh();
    },
    [categoriesById, refresh, showToast],
  );

  const deleteTx = useCallback(
    async (tx: Tx) => {
      await api(`/transactions/${encodeURIComponent(tx.id)}`, { method: 'DELETE' });
      setTransactions(rows => rows.filter(row => row.id !== tx.id));
      if (overviewSelectedTxId === tx.id) setOverviewSelectedTxId(null);
      showToast(
        tx.recurring_id
          ? 'Payment deleted. The recurring schedule is unchanged.'
          : 'Manual transaction deleted',
      );
      await refresh();
    },
    [overviewSelectedTxId, refresh, showToast],
  );

  const saveAllocation = useCallback(
    async (tx: Tx, startMonth: string, months: number) => {
      if (!MONTH_RE.test(startMonth)) throw new Error('Choose a valid start month.');
      const endMonth = shiftMonth(startMonth, months);
      const res = await api(`/transactions/${encodeURIComponent(tx.id)}/allocation`, {
        method: 'PUT',
        body: JSON.stringify({ start_month: startMonth, end_month_exclusive: endMonth }),
      });
      const preview = (res.data.monthly_minor as number[]).slice(0, 3).map(money).join(', ');
      showToast(`Spread set over ${months} months (${preview}${months > 3 ? '…' : ''}).`);
      await refresh();
    },
    [refresh, showToast],
  );

  const removeAllocation = useCallback(
    async (tx: Tx) => {
      await api(`/transactions/${encodeURIComponent(tx.id)}/allocation`, { method: 'DELETE' });
      showToast('Spread removed');
      await refresh();
    },
    [refresh, showToast],
  );

  const syncPlaid = useCallback(
    async (id: string) => {
      try {
        const result = await api(`/plaid/${encodeURIComponent(id)}/sync`, { method: 'POST', body: '{}' });
        showToast(
          `${result.data.added} added, ${result.data.modified} updated, ${result.data.removed} removed. History: ${result.data.update_status || 'pending'}.`,
        );
        await refresh();
      } catch (err) {
        showToast((err as Error).message);
      }
    },
    [refresh, showToast],
  );

  const connectPlaid = useCallback(async () => {
    if (!plaid?.configured) {
      showToast('Add your Plaid Trial Production credentials locally on the VM, then reload this page.');
      return;
    }
    if (
      !window.confirm(
        'This creates a new Plaid Production Item for one bank login. Trial allows 10 lifetime Items; removing one does not restore a slot. Continue only for a login you have not connected before.',
      )
    ) {
      return;
    }
    try {
      const tokenResponse = await api('/plaid/link-token', { method: 'POST', body: '{}' });
      const openLink = () => {
        if (!window.Plaid) {
          showToast('Plaid Link did not load. Check iPad browser internet access and retry.');
          return;
        }
        window.Plaid.create({
          token: tokenResponse.data.link_token,
          onSuccess: async (public_token: string, metadata: any) => {
            try {
              const exchanged = await api('/plaid/exchange', {
                method: 'POST',
                body: JSON.stringify({ public_token, metadata }),
              });
              await refresh();
              showToast(`Connected ${exchanged.data.institution_name}. Fetching initial transaction history…`);
              const sync = await api(`/plaid/${encodeURIComponent(exchanged.data.connection_id)}/sync`, {
                method: 'POST',
                body: '{}',
              });
              showToast(
                `Connected ${exchanged.data.institution_name}: ${sync.data.added} transactions imported. History: ${sync.data.update_status || 'pending'}.`,
              );
              await refresh();
            } catch (err) {
              showToast((err as Error).message);
            }
          },
          onExit: (err: any) => {
            if (err) showToast('Plaid Link exited with an error. Check Accounts & Data and try again.');
          },
        }).open();
      };
      if (window.Plaid) {
        openLink();
        return;
      }
      let script = document.getElementById('plaid-link-sdk') as HTMLScriptElement | null;
      if (!script) {
        script = document.createElement('script');
        script.id = 'plaid-link-sdk';
        script.src = 'https://cdn.plaid.com/link/v2/stable/link-initialize.js';
        script.async = true;
        document.head.appendChild(script);
      }
      script.addEventListener('load', openLink, { once: true });
      script.addEventListener('error', () => showToast('Unable to load Plaid Link from Plaid CDN.'), { once: true });
    } catch (err) {
      showToast((err as Error).message);
    }
  }, [plaid, refresh, showToast]);

  const showMonthControl =
    section === 'overview' || section === 'budget' || section === 'transactions' || section === 'insights';
  const showBasisControl = section === 'overview' || section === 'budget' || section === 'insights';

  return (
    <div className="app-shell">
      <aside className="sidebar" aria-label="Workspace navigation">
        <button type="button" className="brand" onClick={() => navigateTo('overview')}>
          <span className="brand-mark">C</span>
          <span>
            clonarch
            <small>Household</small>
          </span>
        </button>

        <nav className="sidebar-nav" aria-label="Primary navigation">
          <button
            type="button"
            className={`nav-item${section === 'overview' ? ' active' : ''}`}
            aria-current={section === 'overview' ? 'page' : undefined}
            onClick={() => navigateTo('overview')}
          >
            <OverviewIcon size={18} />
            <span>Overview</span>
          </button>

          <button
            type="button"
            className={`nav-item${section === 'budget' ? ' active' : ''}`}
            aria-current={section === 'budget' ? 'page' : undefined}
            onClick={() => navigateTo('budget')}
          >
            <BudgetIcon size={18} />
            <span>Budget</span>
          </button>

          <button
            type="button"
            className={`nav-item${section === 'transactions' ? ' active' : ''}`}
            aria-current={section === 'transactions' ? 'page' : undefined}
            onClick={() => navigateTo('transactions')}
          >
            <TransactionsIcon size={18} />
            <span>Transactions</span>
            {uncategorizedCount > 0 && (
              <span className="nav-badge subtle" aria-label={`${uncategorizedCount} uncategorized`}>
                {uncategorizedCount}
              </span>
            )}
          </button>

          <button
            type="button"
            className={`nav-item${section === 'insights' ? ' active' : ''}`}
            aria-current={section === 'insights' ? 'page' : undefined}
            onClick={() => navigateTo('insights', insightsSubTab)}
          >
            <InsightsIcon size={18} />
            <span>Insights</span>
          </button>

          <button
            type="button"
            className={`nav-item${section === 'rules' ? ' active' : ''}`}
            aria-current={section === 'rules' ? 'page' : undefined}
            onClick={() => navigateTo('rules')}
          >
            <RulesIcon size={18} />
            <span>Rules</span>
            {rulesPendingTotal > 0 && (
              <span className="nav-badge" aria-label={`${rulesPendingTotal} pending suggestions`}>
                {rulesPendingTotal}
              </span>
            )}
          </button>
        </nav>

        <div className="sidebar-footer">
          <button
            type="button"
            className={`nav-item${section === 'accounts' ? ' active' : ''}`}
            aria-current={section === 'accounts' ? 'page' : undefined}
            onClick={() => navigateTo('accounts')}
          >
            <AccountsIcon size={18} />
            <span>Accounts &amp; Data</span>
          </button>
          <ThemeSegmented />
          <div className="lan-indicator">
            <span className="lan-dot" aria-hidden="true" />
            <span>LAN only · USD</span>
          </div>
        </div>
      </aside>

      <div className="workspace">
        <header className="topbar">
          <div className="topbar-left">
            <h1 className="topbar-title">{SECTION_TITLES[section]}</h1>
            {showMonthControl && (
              <div className="month-control">
                <button
                  type="button"
                  aria-label="Previous month"
                  onClick={() => changeMonth(shiftMonth(month, -1))}
                >
                  <ChevronLeftIcon size={16} />
                </button>
                <input
                  type="month"
                  aria-label="Selected month"
                  value={month}
                  onChange={e => {
                    if (MONTH_RE.test(e.target.value)) changeMonth(e.target.value);
                  }}
                />
                <button
                  type="button"
                  aria-label="Next month"
                  onClick={() => changeMonth(shiftMonth(month, 1))}
                >
                  <ChevronRightIcon size={16} />
                </button>
              </div>
            )}
          </div>

          <div className="topbar-right">
            {showBasisControl && (
              <div className="segmented" role="group" aria-label="Spending view">
                <button
                  type="button"
                  className={basis === 'actual' ? 'selected' : ''}
                  aria-pressed={basis === 'actual'}
                  onClick={() => changeBasis('actual')}
                >
                  Actual
                </button>
                <button
                  type="button"
                  className={basis === 'normalized' ? 'selected' : ''}
                  aria-pressed={basis === 'normalized'}
                  onClick={() => changeBasis('normalized')}
                >
                  Smoothed
                </button>
              </div>
            )}
            <button
              type="button"
              className="primary btn-primary"
              onClick={() => setAddModalOpen(true)}
            >
              <PlusIcon size={15} />
              <span>Add</span>
            </button>
          </div>
        </header>

        <main className="main-content">
          {showBasisControl && basis === 'normalized' && (
            <div className="smoothed-banner info" role="note">
              Smoothed view spreads bills you choose over a selected period. Actual charges and income remain unchanged.
            </div>
          )}

          {loading ? (
            <div className="empty">Loading your household data…</div>
          ) : (
            <>
              {section === 'overview' && (
                <OverviewView
                  month={month}
                  basis={basis}
                  report={report}
                  plaid={plaid}
                  transactions={transactions}
                  categories={categories}
                  categoriesById={categoriesById}
                  categoryColors={categoryColors}
                  uncategorizedCount={uncategorizedCount}
                  revision={reportRevision}
                  load={api}
                  onUpdateTx={updateTx}
                  onDeleteTx={deleteTx}
                  onAllocateTx={tx => setOverviewSelectedTxId(tx.id)}
                  onSelectTx={tx => setOverviewSelectedTxId(tx.id)}
                  selectedTxId={overviewSelectedTxId}
                  onSyncPlaid={syncPlaid}
                  onNavigateBudget={opts => {
                    if (opts?.openEditor) setBudgetEditorNonce(v => v + 1);
                    navigateTo('budget');
                  }}
                  onNavigateTransactions={opts => {
                    const onlyUncat = Boolean(opts?.onlyUncategorized);
                    setOnlyUncategorized(onlyUncat);
                    setTxJump(prev => ({
                      scope: 'month',
                      onlyUncat,
                      nonce: prev.nonce + 1,
                    }));
                    navigateTo('transactions');
                  }}
                  onNavigateBreakdown={() => navigateTo('insights', 'breakdown')}
                  onNavigateAccounts={() => navigateTo('accounts')}
                  onOpenAdd={() => setAddModalOpen(true)}
                  onDrilldownCategory={selection =>
                    setOverviewDrilldown({
                      ...selection,
                      basis,
                      filters: { ...defaultFilters },
                    })
                  }
                />
              )}

              {section === 'budget' && (
                <BudgetView
                  month={month}
                  basis={basis}
                  categories={categories}
                  categoryColors={categoryColors}
                  revision={reportRevision}
                  openEditorNonce={budgetEditorNonce}
                  load={api}
                  onUpdateTx={updateTx}
                  onUpdateItemById={updateItemById}
                  onDeleteTx={deleteTx}
                  onSaveAllocation={saveAllocation}
                  onRemoveAllocation={removeAllocation}
                  onCreateRuleFromTx={tx => createRuleFromTx(tx)}
                  onBudgetsSaved={handleMessageAndRefresh}
                />
              )}

              {section === 'transactions' && (
                <TransactionsView
                  month={month}
                  transactions={transactions}
                  categories={categories}
                  categoryColors={categoryColors}
                  load={api}
                  revision={reportRevision}
                  onUpdate={updateTx}
                  onDelete={deleteTx}
                  onSaveAllocation={saveAllocation}
                  onRemoveAllocation={removeAllocation}
                  onCreateRuleFromTx={tx => createRuleFromTx(tx)}
                  onRefresh={() => refresh()}
                  hideNonExpenses={hideNonExpenses}
                  setHideNonExpenses={setHideNonExpenses}
                  expensesOnly={expensesOnly}
                  setExpensesOnly={setExpensesOnly}
                  onlyUncategorized={onlyUncategorized}
                  setOnlyUncategorized={setOnlyUncategorized}
                  initialScope={txJump.scope}
                  initialOnlyUncategorized={txJump.onlyUncat}
                  jumpNonce={txJump.nonce}
                  refreshOnMutation={false}
                />
              )}

              {section === 'insights' && (
                <InsightsView
                  month={month}
                  basis={basis}
                  revision={reportRevision}
                  load={api}
                  categories={categories}
                  onUpdateItem={updateItemById}
                  subTab={insightsSubTab}
                  onSubTabChange={nextSub => {
                    setInsightsSubTab(nextSub);
                    syncUrl('insights', nextSub, month, basis, true);
                  }}
                />
              )}

              {section === 'rules' && (
                <RulesHub
                  categories={categories}
                  load={api}
                  revision={reportRevision}
                  aiPendingCount={aiPendingCount}
                  localPendingCount={localPendingCount}
                  onChanged={handleMessageAndRefresh}
                  onLocalPendingCountChange={setLocalPendingCount}
                />
              )}

              {section === 'accounts' && (
                <AccountsView
                  accounts={accounts}
                  categories={categories}
                  plaid={plaid}
                  revision={reportRevision}
                  load={api}
                  onSaved={handleMessageAndRefresh}
                  onConnectPlaid={connectPlaid}
                  onSyncPlaid={syncPlaid}
                  onOpenAdd={() => setAddModalOpen(true)}
                />
              )}
            </>
          )}
        </main>

        <footer className="workspace-footer">
          Clonarch · Your data stays on this VM · USD · {report?.timezone || 'America/New_York'}
        </footer>
      </div>

      <nav className="mobile-bottom-nav" aria-label="Mobile navigation">
        <button
          type="button"
          className={section === 'overview' ? 'active' : undefined}
          onClick={() => navigateTo('overview')}
        >
          <OverviewIcon size={20} />
          <span>Overview</span>
        </button>
        <button
          type="button"
          className={section === 'budget' ? 'active' : undefined}
          onClick={() => navigateTo('budget')}
        >
          <BudgetIcon size={20} />
          <span>Budget</span>
        </button>
        <button
          type="button"
          className={section === 'transactions' ? 'active' : undefined}
          onClick={() => navigateTo('transactions')}
        >
          <TransactionsIcon size={20} />
          <span>Ledger</span>
          {uncategorizedCount > 0 && <span className="mobile-badge">{uncategorizedCount}</span>}
        </button>
        <button
          type="button"
          className={section === 'insights' ? 'active' : undefined}
          onClick={() => navigateTo('insights', insightsSubTab)}
        >
          <InsightsIcon size={20} />
          <span>Insights</span>
        </button>
        <button
          type="button"
          className={section === 'rules' ? 'active' : undefined}
          onClick={() => navigateTo('rules')}
        >
          <RulesIcon size={20} />
          <span>Rules</span>
          {rulesPendingTotal > 0 && <span className="mobile-badge">{rulesPendingTotal}</span>}
        </button>
        <button
          type="button"
          className={section === 'accounts' ? 'active' : undefined}
          onClick={() => navigateTo('accounts')}
        >
          <AccountsIcon size={20} />
          <span>Accounts</span>
        </button>
      </nav>

      {section === 'overview' && (
        <TransactionInspector
          transaction={overviewSelectedTx}
          categories={categories}
          onClose={() => setOverviewSelectedTxId(null)}
          onUpdate={updateTx}
          onDelete={deleteTx}
          onSaveAllocation={saveAllocation}
          onRemoveAllocation={removeAllocation}
          onCreateRuleFromTx={tx => createRuleFromTx(tx)}
        />
      )}

      {overviewDrilldown && (
        <TrendItemsDialog
          selection={overviewDrilldown}
          load={api}
          categories={categories}
          onUpdateItem={updateItemById}
          onClose={() => setOverviewDrilldown(null)}
        />
      )}

      {addModalOpen && (
        <div
          className="modal-backdrop"
          onMouseDown={e => {
            if (e.target === e.currentTarget) setAddModalOpen(false);
          }}
        >
          <div className="modal modal-wide" role="dialog" aria-modal="true" aria-labelledby="add-tx-modal-title">
            <button
              type="button"
              className="modal-close"
              aria-label="Close add transaction dialog"
              onClick={() => setAddModalOpen(false)}
            >
              <CloseIcon size={18} />
            </button>
            <div className="eyebrow">MANUAL ENTRY</div>
            <h2 id="add-tx-modal-title">Add a transaction</h2>
            <p className="muted">
              Enter a one-time transaction or repeating monthly expense, including accounts not connected to Plaid.
            </p>
            <ManualTransactionForm
              accounts={accounts}
              categories={categories}
              load={api}
              onSaved={async message => {
                setAddModalOpen(false);
                await handleMessageAndRefresh(message);
              }}
            />
          </div>
        </div>
      )}

      <Toast toast={toast} onDismiss={dismissToast} />
    </div>
  );
}

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}
