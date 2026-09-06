import type {
  CreateCategoryBody,
  GetAllTransactionsParams,
  InsertTransaction,
  Category as OfficialCategory,
  Tag as OfficialTag,
  Transaction as OfficialTransaction,
} from "@lunch-money/lunch-money-js-v2";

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

export type Category = Pick<
  OfficialCategory,
  | "id"
  | "name"
  | "is_group"
  | "group_id"
  | "is_income"
  | "exclude_from_budget"
  | "exclude_from_totals"
> & { children?: Category[] };

export type Transaction = Pick<
  OfficialTransaction,
  | "id"
  | "date"
  | "amount"
  | "currency"
  | "payee"
  | "notes"
  | "category_id"
  | "tag_ids"
  | "manual_account_id"
  | "external_id"
  | "status"
  | "is_pending"
  | "is_split_parent"
  | "split_parent_id"
  | "is_group_parent"
  | "group_parent_id"
  | "updated_at"
> & { children?: Transaction[] };

/** Lunch Money accepts amounts as numbers or decimal strings; writes keep exact decimal text. */
export type TransactionWrite = Required<
  Pick<
    InsertTransaction,
    "date" | "amount" | "currency" | "payee" | "manual_account_id" | "external_id"
  >
> &
  Pick<InsertTransaction, "notes" | "category_id" | "status">;

export type CategoryWrite = CreateCategoryBody;
export type TransactionFilters = GetAllTransactionsParams;
export type SharedTag = Pick<OfficialTag, "id" | "name"> &
  Partial<Pick<OfficialTag, "archived_at">>;

export interface CreateOutcome {
  externalId: string;
  familyId: Id;
  created: boolean;
}

export interface TransactionUpdate {
  id: Id;
  write: TransactionWrite;
}

export interface LunchMoneyApi {
  accountId(): Promise<Id>;
  categories(): Promise<Category[]>;
  createCategory(category: CategoryWrite): Promise<Category>;
  tags(): Promise<SharedTag[]>;
  transactions(filters?: TransactionFilters): Promise<Transaction[]>;
  transaction(id: Id): Promise<Transaction | undefined>;
  createTransactions(transactions: TransactionWrite[]): Promise<CreateOutcome[]>;
  updateTransactions(transactions: TransactionUpdate[]): Promise<void>;
  deleteTransactions(ids: Id[]): Promise<void>;
}

export interface SyncStats {
  created: number;
  adopted: number;
  updated: number;
  deleted: number;
  unchanged: number;
  categories: number;
}

export type SyncOperation =
  | { kind: "create-category"; source: string; category: string }
  | {
      kind: "create" | "adopt" | "update" | "delete";
      source: string;
      externalId: string;
      familyId?: Id;
      date?: string;
      payee?: string;
      amount?: string | number;
    };

export interface SyncLink {
  familyId: Id;
  rootId: Id;
}

export interface SourceBinding {
  familyBudgetId: Id;
  familyAccountId: Id;
  sharedTag: string;
}

export interface SourceState {
  cursor?: string;
  links: Record<string, SyncLink>;
  binding?: SourceBinding;
}

export interface SyncState {
  version: 1;
  sources: Record<string, SourceState>;
}

export interface SyncOptions {
  full?: boolean;
  dryRun?: boolean;
  now?: Date;
  sharedTag?: string;
  onOperation?: (operation: SyncOperation) => void;
  onCheckpoint?: (state: SyncState) => Promise<void>;
}
