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

export type NavSection = 'overview' | 'transactions' | 'insights' | 'rules' | 'accounts';

export type { Tx };
