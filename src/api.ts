import {
  LunchMoneyClient,
  type Category as OfficialCategory,
  type CreateCategoryBody,
  type CreateTransactionsBody,
  type GetAllCategoriesParams,
  type GetAllTransactionsParams,
  type InsertTransactionsResponse,
  type Tag as OfficialTag,
  type Transaction as OfficialTransaction,
  type UpdateCategoryBody,
  type UpdateTransactionBody,
  type User,
} from "@lunch-money/lunch-money-js-v2";

import type {
  Category,
  Id,
  LunchMoneyApi,
  Transaction,
  TransactionWrite,
} from "./types.js";

/**
 * The small part of the generated client used by this application.
 *
 * Keeping this structural makes the adapter straightforward to test with an
 * in-memory fake while the default constructor still creates the official SDK
 * client.
 */
export interface LunchMoneyClientLike {
  user: {
    getMe(): Promise<unknown>;
  };
  categories: {
    getAll(params?: GetAllCategoriesParams): Promise<unknown>;
    create(data: CreateCategoryBody): Promise<unknown>;
    update(id: number, data: UpdateCategoryBody): Promise<unknown>;
  };
  tags: {
    getAll(): Promise<unknown>;
  };
  transactions: {
    getAll(params?: GetAllTransactionsParams): Promise<unknown>;
    create(data: CreateTransactionsBody): Promise<unknown>;
    update(id: number, data: UpdateTransactionBody): Promise<unknown>;
    delete(id: number): Promise<void>;
  };
}

const TRANSACTION_PAGE_SIZE = 2_000;

export class LunchMoneyClientAdapter implements LunchMoneyApi {
  private readonly client: LunchMoneyClientLike;

  constructor(token: string, client?: LunchMoneyClientLike) {
    this.client = client ?? new LunchMoneyClient({ apiKey: token });
  }

  async accountId(): Promise<Id> {
    const user = (await this.client.user.getMe()) as User;
    return user.account_id;
  }

  async categories(): Promise<Category[]> {
    const categories = (await this.client.categories.getAll()) as OfficialCategory[];
    return categories as unknown as Category[];
  }

  async createCategory(category: Record<string, unknown>): Promise<Category> {
    const created = await this.client.categories.create(category as CreateCategoryBody);
    return created as OfficialCategory as unknown as Category;
  }

  async updateCategory(id: Id, category: Record<string, unknown>): Promise<Category> {
    const updated = await this.client.categories.update(id, category as UpdateCategoryBody);
    return updated as OfficialCategory as unknown as Category;
  }

  async tags(): Promise<Array<{ id: Id; name: string; archived_at?: string | null }>> {
    const tags = (await this.client.tags.getAll()) as OfficialTag[];
    return tags as Array<{ id: Id; name: string; archived_at?: string | null }>;
  }

  async transactions(
    filters: Record<string, string | number | boolean> = {},
  ): Promise<Transaction[]> {
    const transactions: Transaction[] = [];
    let offset = 0;

    while (true) {
      const params = {
        ...filters,
        limit: TRANSACTION_PAGE_SIZE,
        offset,
      } as GetAllTransactionsParams;
      const page = (await this.client.transactions.getAll(params)) as {
        transactions: OfficialTransaction[];
        hasMore: boolean;
      };

      transactions.push(...(page.transactions as unknown as Transaction[]));
      if (!page.hasMore) {
        return transactions;
      }
      offset += TRANSACTION_PAGE_SIZE;
    }
  }

  async createTransaction(transaction: TransactionWrite): Promise<Transaction> {
    const data = {
      transactions: [transaction],
    } as unknown as CreateTransactionsBody;
    const response = (await this.client.transactions.create(data)) as InsertTransactionsResponse;
    const created = response.transactions[0];

    if (created !== undefined) {
      return created as unknown as Transaction;
    }

    if (response.skipped_duplicates.length > 0) {
      throw new Error(
        "Lunch Money skipped this transaction as a duplicate; run with --full to reconcile it.",
      );
    }

    throw new Error("Lunch Money did not return a created transaction.");
  }

  async updateTransaction(id: Id, transaction: Partial<TransactionWrite>): Promise<Transaction> {
    const updated = await this.client.transactions.update(
      id,
      transaction as UpdateTransactionBody,
    );
    return updated as OfficialTransaction as unknown as Transaction;
  }

  async deleteTransaction(id: Id): Promise<void> {
    await this.client.transactions.delete(id);
  }
}
