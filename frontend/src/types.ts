import type { Tx } from './TransactionList';

export type Account = {
  id: string;
  name: string;
  owner: string;
  kind: string;
};

export type Category = {
  id: string;
  name: string;
};

export type Basis = 'actual' | 'normalized';

export type ApiLoader = (path: string, options?: RequestInit) => Promise<any>;

export type ToastAction = {
  label: string;
  onClick: () => void | Promise<void>;
  variant?: 'primary' | 'secondary';
};

export type ToastState = {
  id: number;
  message: string;
  actions?: ToastAction[];
};

export type NavSection = 'overview' | 'budget' | 'transactions' | 'insights' | 'rules' | 'accounts';

export type CategoryBudgetItem = {
  category_id: string;
  category_name: string;
  is_essential: boolean;
  monthly_budget_minor: number | null;
};

export type MonthPace = {
  state: 'past' | 'current' | 'future';
  day_of_month: number | null;
  days_in_month: number;
  elapsed_ratio_bps: number;
};

export type BudgetSummary = {
  has_budgets: boolean;
  budgeted_count: number;
  total_budget_minor: number;
  total_budgeted_spent_minor: number;
  non_essential_budget_minor: number;
  non_essential_budgeted_spent_minor: number;
  non_essential_unbudgeted_spent_minor: number;
  non_essential_total_spent_minor: number;
  non_essential_3mo_avg_minor: number | null;
  essential_budget_minor: number;
  essential_budgeted_spent_minor: number;
  essential_unbudgeted_spent_minor: number;
  essential_total_spent_minor: number;
  uncategorized_regular_spent_minor: number;
  regular_total_spent_minor: number;
  exceptional_total_spent_minor: number;
  overall_total_spent_minor: number;
};

export type BudgetCategoryRow = {
  category_id: string;
  category_name: string;
  is_essential: boolean;
  monthly_budget_minor: number | null;
  regular_spent_minor: number;
  exceptional_spent_minor: number;
  prior_3mo_regular_avg_minor: number;
  tx_count: number;
};

export type BudgetSpotlightItem = Tx & {
  contribution_minor: number;
};

export type BudgetReport = {
  month: string;
  currency: string;
  timezone: string;
  basis: Basis;
  pace: MonthPace;
  summary: BudgetSummary;
  categories: BudgetCategoryRow[];
  exceptional_items: BudgetSpotlightItem[];
  large_regular_items: BudgetSpotlightItem[];
};

export type { Tx };
