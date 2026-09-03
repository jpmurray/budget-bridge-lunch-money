import {
  LunchMoneyClient,
  type CreateCategoryBody,
  type CreateTransactionsBody,
  type DeleteTransactionsBody,
  type GetAllCategoriesParams,
  type GetAllTransactionsParams,
  type SkippedExistingExternalId,
  type Tag as OfficialTag,
  type Transaction as OfficialTransaction,
  type UpdateTransactionsBody,
  type User,
} from "@lunch-money/lunch-money-js-v2";

import type {
  Category,
  CategoryWrite,
  CreateOutcome,
  Id,
  LunchMoneyApi,
  Transaction,
  TransactionFilters,
  TransactionUpdate,
  TransactionWrite,
} from "./types.js";

/** The small structural surface of the generated client used by this app. */
export interface LunchMoneyClientLike {
  user: { getMe(): Promise<Pick<User, "account_id">> };
  categories: {
    getAll(params?: GetAllCategoriesParams): Promise<Category[]>;
    create(data: CreateCategoryBody): Promise<Category>;
  };
  tags: { getAll(): Promise<Array<Pick<OfficialTag, "id" | "name" | "archived_at">>> };
  transactions: {
    getAll(params?: GetAllTransactionsParams): Promise<{ transactions: Transaction[]; hasMore: boolean }>;
    create(data: CreateTransactionsBody): Promise<CreateResponse>;
    updateMany(data: UpdateTransactionsBody): Promise<unknown>;
    deleteMany(data: DeleteTransactionsBody): Promise<void>;
  };
}

type CreateResponse = {
  transactions: Array<Pick<OfficialTransaction, "id" | "external_id">>;
  skipped_duplicates?: Array<Pick<SkippedExistingExternalId, "reason" | "request_transactions_index" | "existing_transaction_id" | "request_transaction">>;
};

export type Sleep = (milliseconds: number) => Promise<void>;
export interface RetryingFetchOptions {
  sleep?: Sleep;
  fetch?: (input: Request) => Promise<Response>;
  maxRetries?: number;
  baseDelayMs?: number;
}

const TRANSACTION_PAGE_SIZE = 2_000;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BASE_DELAY_MS = 100;
const defaultSleep: Sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

/** Fetch wrapper used by the official SDK, with bounded transient retries. */
export async function retryingFetch(
  input: Request,
  optionsOrSleep: RetryingFetchOptions | Sleep = {},
): Promise<Response> {
  const options = typeof optionsOrSleep === "function" ? { sleep: optionsOrSleep } : optionsOrSleep;
  const sleep = options.sleep ?? defaultSleep;
  const fetch = options.fetch ?? globalThis.fetch;
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const pristine = input.clone();

  for (let retry = 0; ; retry += 1) {
    try {
      const response = await fetch(pristine.clone());
      if (!retryable(response.status) || retry >= maxRetries) return response;
      await sleep(retryAfter(response) ?? baseDelayMs * 2 ** retry);
    } catch (error) {
      if (isAbortError(error) || retry >= maxRetries) throw error;
      await sleep(baseDelayMs * 2 ** retry);
    }
  }
}

function retryable(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

function retryAfter(response: Response): number | undefined {
  const value = response.headers.get("Retry-After");
  if (value === null) return undefined;
  const seconds = Number(value.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

function isAbortError(error: unknown): boolean {
  return (
    (typeof DOMException !== "undefined" && error instanceof DOMException && error.name === "AbortError") ||
    (typeof error === "object" && error !== null && "name" in error && error.name === "AbortError")
  );
}

function convertCategory(category: Category): Category {
  return {
    id: category.id,
    name: category.name,
    is_group: category.is_group,
    group_id: category.group_id,
    is_income: category.is_income,
    exclude_from_budget: category.exclude_from_budget,
    exclude_from_totals: category.exclude_from_totals,
    ...(category.children === undefined ? {} : { children: category.children.map(convertCategory) }),
  };
}

function convertTransaction(transaction: Transaction): Transaction {
  return {
    id: transaction.id,
    date: transaction.date,
    amount: transaction.amount,
    currency: transaction.currency,
    payee: transaction.payee,
    notes: transaction.notes,
    category_id: transaction.category_id,
    tag_ids: transaction.tag_ids,
    manual_account_id: transaction.manual_account_id,
    external_id: transaction.external_id,
    status: transaction.status,
    is_pending: transaction.is_pending,
    ...(transaction.is_split_parent === undefined ? {} : { is_split_parent: transaction.is_split_parent }),
    split_parent_id: transaction.split_parent_id,
    is_group_parent: transaction.is_group_parent,
    group_parent_id: transaction.group_parent_id,
    updated_at: transaction.updated_at,
    ...(transaction.children === undefined ? {} : { children: transaction.children.map(convertTransaction) }),
  };
}

function externalId(value: { external_id?: string | null } | undefined): string | undefined {
  return typeof value?.external_id === "string" ? value.external_id : undefined;
}

function requestExternalId(writes: TransactionWrite[], index: number): string {
  const value = writes[index]?.external_id;
  if (typeof value !== "string") throw new Error("A transaction create request must have an external_id.");
  return value;
}

function correlateCreateResponse(
  writes: TransactionWrite[],
  response: CreateResponse,
): CreateOutcome[] {
  const outcomes: Array<CreateOutcome | undefined> = Array.from({ length: writes.length });
  const indexByExternalId = new Map<string, number>();
  writes.forEach((_, index) => {
    const id = requestExternalId(writes, index);
    if (indexByExternalId.has(id)) throw new Error(`Cannot correlate create response: duplicate request external_id '${id}'.`);
    indexByExternalId.set(id, index);
  });
  const claim = (index: number, outcome: CreateOutcome): void => {
    if (index < 0 || index >= writes.length || outcomes[index] !== undefined) {
      throw new Error("Cannot correlate Lunch Money create response to the requested transactions.");
    }
    outcomes[index] = outcome;
  };

  for (const inserted of response.transactions ?? []) {
    const id = externalId(inserted);
    const index = id === undefined ? undefined : indexByExternalId.get(id);
    if (id === undefined || index === undefined || typeof inserted.id !== "number") {
      throw new Error("Cannot correlate created transaction response to a request.");
    }
    claim(index, { externalId: id, familyId: inserted.id, created: true });
  }
  for (const skipped of response.skipped_duplicates ?? []) {
    if (skipped.reason !== "duplicate_external_id" || typeof skipped.existing_transaction_id !== "number") {
      throw new Error("Lunch Money returned a skipped duplicate without an existing transaction ID.");
    }
    const skippedId = externalId(skipped.request_transaction);
    const requestIndex = skipped.request_transactions_index;
    if (requestIndex !== undefined && (!Number.isInteger(requestIndex) || requestIndex < 0)) {
      throw new Error("Cannot correlate Lunch Money skipped duplicate response to a request.");
    }
    const index = requestIndex ?? (skippedId === undefined ? undefined : indexByExternalId.get(skippedId));
    if (index === undefined) throw new Error("Cannot correlate Lunch Money skipped duplicate response to a request.");
    claim(index, { externalId: requestExternalId(writes, index), familyId: skipped.existing_transaction_id, created: false });
  }
  if (outcomes.some((outcome) => outcome === undefined)) {
    throw new Error("Cannot correlate Lunch Money create response: some requests were not returned.");
  }
  return outcomes.filter((outcome): outcome is CreateOutcome => outcome !== undefined);
}

export class LunchMoneyClientAdapter implements LunchMoneyApi {
  private readonly client: LunchMoneyClientLike;

  constructor(token: string, client?: LunchMoneyClientLike) {
    this.client = client ?? new LunchMoneyClient({ apiKey: token, fetch: retryingFetch });
  }

  async accountId(): Promise<Id> {
    return (await this.client.user.getMe()).account_id;
  }

  async categories(): Promise<Category[]> {
    return (await this.client.categories.getAll()).map(convertCategory);
  }

  async createCategory(category: CategoryWrite): Promise<Category> {
    return convertCategory(await this.client.categories.create(category));
  }

  async tags(): Promise<Array<{ id: Id; name: string; archived_at?: string | null }>> {
    return (await this.client.tags.getAll()).map(({ id, name, archived_at }) => ({ id, name, archived_at }));
  }

  async transactions(filters: TransactionFilters = {}): Promise<Transaction[]> {
    const result: Transaction[] = [];
    for (let offset = 0; ; offset += TRANSACTION_PAGE_SIZE) {
      const page = await this.client.transactions.getAll({
        ...filters,
        limit: TRANSACTION_PAGE_SIZE,
        offset,
      });
      result.push(...page.transactions.map(convertTransaction));
      if (!page.hasMore) return result;
    }
  }

  async createTransactions(writes: TransactionWrite[]): Promise<CreateOutcome[]> {
    const response = await this.client.transactions.create({ transactions: writes });
    return correlateCreateResponse(writes, response);
  }

  async updateTransactions(updates: TransactionUpdate[]): Promise<void> {
    await this.client.transactions.updateMany({ transactions: updates.map(({ id, write }) => ({ id, ...write })) });
  }

  async deleteTransactions(ids: Id[]): Promise<void> {
    await this.client.transactions.deleteMany({ ids });
  }
}
