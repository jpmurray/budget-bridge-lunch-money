export type Id = number;

export interface SourceConfig {
  name: string;
  token: string;
  familyAccountId: Id;
}

export interface Config {
  familyToken: string;
  sharedTag: string;
  sources: SourceConfig[];
}

export interface Category {
  id: Id;
  name: string;
  is_group: boolean;
  group_id?: Id | null;
  children?: Category[];
  is_income?: boolean;
  exclude_from_budget?: boolean;
  exclude_from_totals?: boolean;
}

export interface Transaction {
  id: Id;
  date: string;
  amount: string | number;
  currency: string;
  payee: string;
  notes?: string | null;
  category_id?: Id | null;
  tag_ids?: Id[];
  manual_account_id?: Id | null;
  external_id?: string | null;
  status?: string;
  is_pending?: boolean;
  is_split_parent?: boolean;
  is_group_parent?: boolean;
  split_parent_id?: Id | null;
  group_parent_id?: Id | null;
  children?: Transaction[];
  updated_at: string;
}

export interface TransactionWrite {
  date: string;
  amount: string | number;
  currency: string;
  payee: string;
  notes?: string | null;
  category_id?: Id | null;
  manual_account_id: Id;
  external_id: string;
  status?: "reviewed" | "unreviewed";
}

export interface LunchMoneyApi {
  accountId(): Promise<Id>;
  categories(): Promise<Category[]>;
  createCategory(category: Record<string, unknown>): Promise<Category>;
  updateCategory(id: Id, category: Record<string, unknown>): Promise<Category>;
  tags(): Promise<Array<{ id: Id; name: string; archived_at?: string | null }>>;
  transactions(filters?: Record<string, string | number | boolean>): Promise<Transaction[]>;
  createTransaction(transaction: TransactionWrite): Promise<Transaction>;
  updateTransaction(id: Id, transaction: Partial<TransactionWrite>): Promise<Transaction>;
  deleteTransaction(id: Id): Promise<void>;
}

export interface SyncStats {
  created: number;
  updated: number;
  deleted: number;
  unchanged: number;
}

export interface SyncLink {
  familyId: Id;
  rootId: Id;
}

export interface SourceState {
  cursor?: string;
  links: Record<string, SyncLink>;
}

export interface SyncState {
  version: 1;
  sources: Record<string, SourceState>;
}
