import assert from "node:assert/strict";
import test from "node:test";

import { LunchMoneyClientAdapter, type LunchMoneyClientLike } from "../src/api.js";
import type { Category, Transaction, TransactionWrite } from "../src/types.js";

const transaction = (id: number): Transaction => ({
  id,
  date: "2026-01-02",
  amount: "12.3400",
  currency: "usd",
  payee: `Payee ${id}`,
  updated_at: "2026-01-02T00:00:00.000Z",
});

const category: Category = {
  id: 7,
  name: "Groceries",
  is_group: false,
};

const createInput: TransactionWrite = {
  date: "2026-01-02",
  amount: 12.34,
  currency: "usd",
  payee: "Groceries",
  manual_account_id: 42,
  external_id: "receipt-1",
};

test("accountId, categories, tags, and category writes delegate to the SDK", async () => {
  const calls: string[] = [];
  const fake: LunchMoneyClientLike = {
    user: {
      async getMe() {
        calls.push("me");
        return { account_id: 123 };
      },
    },
    categories: {
      async getAll() {
        calls.push("categories.getAll");
        return [category];
      },
      async create(data) {
        calls.push(`categories.create:${data.name}`);
        return { ...category, id: 8 };
      },
      async update(id, data) {
        calls.push(`categories.update:${id}:${data.name}`);
        return { ...category, id, name: String(data.name) };
      },
    },
    tags: {
      async getAll() {
        calls.push("tags.getAll");
        return [{ id: 3, name: "Shared", archived_at: null }];
      },
    },
    transactions: {
      async getAll() {
        return { transactions: [], hasMore: false };
      },
      async create() {
        return { transactions: [], skipped_duplicates: [] };
      },
      async update() {
        return transaction(1);
      },
      async delete() {
        return undefined;
      },
    },
  };

  const api = new LunchMoneyClientAdapter("unused-token", fake);
  assert.equal(await api.accountId(), 123);
  assert.deepEqual(await api.categories(), [category]);
  assert.deepEqual(await api.tags(), [{ id: 3, name: "Shared", archived_at: null }]);
  assert.deepEqual(await api.createCategory({ name: "New" }), { ...category, id: 8 });
  assert.deepEqual(await api.updateCategory(8, { name: "Updated" }), {
    ...category,
    id: 8,
    name: "Updated",
  });
  assert.deepEqual(calls, [
    "me",
    "categories.getAll",
    "tags.getAll",
    "categories.create:New",
    "categories.update:8:Updated",
  ]);
});

test("transactions paginates with a 2,000-item page size and preserves filters", async () => {
  const pages = [
    { transactions: [transaction(1)], hasMore: true },
    { transactions: [transaction(2)], hasMore: false },
  ];
  const requests: Array<Record<string, string | number | boolean>> = [];
  const fake: LunchMoneyClientLike = {
    user: { async getMe() { return { account_id: 1 }; } },
    categories: {
      async getAll() { return []; },
      async create() { return category; },
      async update() { return category; },
    },
    tags: { async getAll() { return []; } },
    transactions: {
      async getAll(params) {
        requests.push({ ...(params ?? {}) });
        const page = pages.shift();
        assert.ok(page);
        return page;
      },
      async create() { return { transactions: [], skipped_duplicates: [] }; },
      async update() { return transaction(1); },
      async delete() { return undefined; },
    },
  };

  const api = new LunchMoneyClientAdapter("unused-token", fake);
  assert.deepEqual(await api.transactions({ manual_account_id: 42, include_pending: true }), [
    transaction(1),
    transaction(2),
  ]);
  assert.deepEqual(requests, [
    { manual_account_id: 42, include_pending: true, limit: 2000, offset: 0 },
    { manual_account_id: 42, include_pending: true, limit: 2000, offset: 2000 },
  ]);
});

test("transaction create, update, and delete delegate to the SDK", async () => {
  const calls: Array<{ operation: string; value: unknown }> = [];
  const created = transaction(10);
  const updated = transaction(11);
  const fake: LunchMoneyClientLike = {
    user: { async getMe() { return { account_id: 1 }; } },
    categories: {
      async getAll() { return []; },
      async create() { return category; },
      async update() { return category; },
    },
    tags: { async getAll() { return []; } },
    transactions: {
      async getAll() { return { transactions: [], hasMore: false }; },
      async create(data) {
        calls.push({ operation: "create", value: data });
        return { transactions: [created], skipped_duplicates: [] };
      },
      async update(id, data) {
        calls.push({ operation: "update", value: { id, data } });
        return updated;
      },
      async delete(id) {
        calls.push({ operation: "delete", value: id });
      },
    },
  };

  const api = new LunchMoneyClientAdapter("unused-token", fake);
  assert.deepEqual(await api.createTransaction(createInput), created);
  assert.deepEqual(await api.updateTransaction(10, { notes: "Updated" }), updated);
  await api.deleteTransaction(10);
  assert.deepEqual(calls, [
    { operation: "create", value: { transactions: [createInput] } },
    { operation: "update", value: { id: 10, data: { notes: "Updated" } } },
    { operation: "delete", value: 10 },
  ]);
});

test("createTransaction reports duplicate-skipped inserts instead of inventing an ID", async () => {
  const fake: LunchMoneyClientLike = {
    user: { async getMe() { return { account_id: 1 }; } },
    categories: {
      async getAll() { return []; },
      async create() { return category; },
      async update() { return category; },
    },
    tags: { async getAll() { return []; } },
    transactions: {
      async getAll() { return { transactions: [], hasMore: false }; },
      async create() {
        return {
          transactions: [],
          skipped_duplicates: [{ existing_transaction_id: 99, reason: "duplicate_external_id" }],
        };
      },
      async update() { return transaction(1); },
      async delete() { return undefined; },
    },
  };

  const api = new LunchMoneyClientAdapter("unused-token", fake);
  await assert.rejects(
    api.createTransaction(createInput),
    (error: unknown) =>
      error instanceof Error &&
      error.message.includes("duplicate") &&
      error.message.includes("--full"),
  );
});
