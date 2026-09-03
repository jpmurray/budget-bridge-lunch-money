import assert from "node:assert/strict";
import test from "node:test";
import { syncAll } from "../src/sync.js";
import type {
  Category,
  Id,
  LunchMoneyApi,
  SourceConfig,
  Transaction,
  TransactionWrite,
} from "../src/types.js";

class FakeApi implements LunchMoneyApi {
  nextId = 1000;
  transactionsData: Transaction[] = [];
  created: TransactionWrite[] = [];
  updated: Array<{ id: Id; write: Partial<TransactionWrite> }> = [];
  deleted: Id[] = [];
  transactionCalls: Array<Record<string, string | number | boolean> | undefined> = [];
  constructor(
    readonly id: Id,
    public categoryData: Category[] = [],
    public tagData = [{ id: 1, name: "Shared" }],
  ) {}
  async accountId() { return this.id; }
  async categories() { return this.categoryData; }
  async createCategory(input: Record<string, unknown>) {
    const category = { id: ++this.nextId, is_group: false, ...input } as Category;
    this.categoryData.push(category);
    return category;
  }
  async updateCategory(id: Id, input: Record<string, unknown>) {
    const old = this.categoryData.find((category) => category.id === id);
    return { ...(old ?? { id, name: "", is_group: false }), ...input } as Category;
  }
  async tags() { return this.tagData; }
  async transactions(filters?: Record<string, string | number | boolean>) {
    this.transactionCalls.push(filters);
    return this.transactionsData.filter((transaction) => {
      if (this.deleted.includes(transaction.id)) return false;
      if (filters?.manual_account_id !== undefined && transaction.manual_account_id !== filters.manual_account_id) return false;
      if (filters?.tag_id !== undefined && !(transaction.tag_ids?.includes(Number(filters.tag_id)) ?? false)) return false;
      if (filters?.updated_since !== undefined && transaction.updated_at < String(filters.updated_since)) return false;
      return true;
    });
  }
  async createTransaction(write: TransactionWrite) {
    this.created.push(write);
    const transaction = { id: ++this.nextId, updated_at: "2026-01-01T00:00:00Z", ...write } as Transaction;
    this.transactionsData.push(transaction);
    return transaction;
  }
  async updateTransaction(id: Id, write: Partial<TransactionWrite>) {
    this.updated.push({ id, write });
    const index = this.transactionsData.findIndex((transaction) => transaction.id === id);
    const transaction = { ...this.transactionsData[index], ...write } as Transaction;
    if (index >= 0) this.transactionsData[index] = transaction;
    return transaction;
  }
  async deleteTransaction(id: Id) { this.deleted.push(id); }
}

const config = (familyAccountId: Id): SourceConfig => ({ name: "private", token: "token", familyAccountId });
const tx = (id: Id, extra: Partial<Transaction> = {}): Transaction => ({
  id, date: "2026-01-02", amount: "12.00", currency: "CAD", payee: "Shop", notes: "note",
  category_id: null, tag_ids: [1], status: "reviewed", updated_at: "2026-01-02T00:00:00Z", ...extra,
});
const initialState = () => ({ version: 1 as const, sources: {} });

test("creates a copy and is idempotent", async () => {
  const source = new FakeApi(10);
  source.transactionsData = [tx(7)];
  const family = new FakeApi(99);
  const first = await syncAll(family, [{ config: config(50), api: source }], initialState(), { now: new Date("2026-01-03T00:00:00Z") });
  assert.equal(first.stats.created, 1);
  const second = await syncAll(family, [{ config: config(50), api: source }], first.state, { now: new Date("2026-01-03T00:01:00Z") });
  assert.equal(second.stats.unchanged, 0);
  assert.equal(second.stats.updated, 0);
  assert.equal(family.created.length, 1);
  assert.equal(family.transactionCalls.length, 1);
});

test("namespaces identical transaction IDs by source account", async () => {
  const one = new FakeApi(10); one.transactionsData = [tx(7)];
  const two = new FakeApi(20); two.transactionsData = [tx(7)];
  const family = new FakeApi(99);
  const result = await syncAll(family, [{ config: config(50), api: one }, { config: config(60), api: two }], initialState());
  assert.deepEqual(family.created.map((item) => item.external_id).sort(), ["lmshare:10:7", "lmshare:20:7"]);
  assert.equal(Object.keys(result.state.sources).length, 2);
});

test("supports a configured tag and rejects Family as its own source", async () => {
  const source = new FakeApi(10, [], [{ id: 4, name: "Household" }]);
  source.transactionsData = [tx(7, { tag_ids: [4] })];
  const family = new FakeApi(99);
  const result = await syncAll(family, [{ config: config(50), api: source }], initialState(), {
    sharedTag: "Household",
  });
  assert.equal(result.stats.created, 1);

  await assert.rejects(
    syncAll(family, [{ config: config(50), api: new FakeApi(99) }], initialState()),
    /cannot also be configured/,
  );
});

test("updates a changed transaction and removes a tag incrementally", async () => {
  const source = new FakeApi(10); source.transactionsData = [tx(7)];
  const family = new FakeApi(99);
  const first = await syncAll(family, [{ config: config(50), api: source }], initialState(), { now: new Date("2026-01-03T00:00:00Z") });
  source.transactionsData = [tx(7, { amount: "13.00", updated_at: "2026-01-03T00:00:00Z" })];
  const second = await syncAll(family, [{ config: config(50), api: source }], first.state, { now: new Date("2026-01-04T00:00:00Z") });
  assert.equal(second.stats.updated, 1);
  source.transactionsData = [tx(7, { tag_ids: [], updated_at: "2026-01-04T00:00:00Z" })];
  const third = await syncAll(family, [{ config: config(50), api: source }], second.state, { now: new Date("2026-01-05T00:00:00Z") });
  assert.equal(third.stats.deleted, 1);
  assert.deepEqual(third.state.sources["10"]?.links, {});
});

test("full run removes a family copy whose source transaction disappeared", async () => {
  const source = new FakeApi(10); source.transactionsData = [tx(7)];
  const family = new FakeApi(99);
  const first = await syncAll(family, [{ config: config(50), api: source }], initialState());
  source.transactionsData = [];
  const second = await syncAll(family, [{ config: config(50), api: source }], first.state, { full: true });
  assert.equal(second.stats.deleted, 1);
  assert.equal(family.transactionsData.filter((item) => !family.deleted.includes(item.id)).length, 0);
});

test("creates and maps a grouped category", async () => {
  const source = new FakeApi(10, [{ id: 2, name: "Food", is_group: true, is_income: false }, { id: 3, name: "Groceries", is_group: false, group_id: 2 }]);
  source.transactionsData = [tx(7, { category_id: 3 })];
  const family = new FakeApi(99);
  const result = await syncAll(family, [{ config: config(50), api: source }], initialState());
  assert.equal(family.categoryData.length, 2);
  const copy = family.transactionsData.find((item) => item.external_id === "lmshare:10:7");
  const child = family.categoryData.find((category) => category.name === "Groceries");
  assert.equal(copy?.category_id, child?.id);
  assert.equal(result.stats.created, 1);
});

test("flattens a tagged split parent into child transactions", async () => {
  const source = new FakeApi(10);
  source.transactionsData = [tx(8, {
    tag_ids: [1], is_split_parent: true,
    children: [tx(9, { tag_ids: [], amount: "5.00" }), tx(10, { tag_ids: [], amount: "7.00" })],
  }), tx(9, { tag_ids: [], split_parent_id: 8, amount: "5.00" }), tx(10, { tag_ids: [], split_parent_id: 8, amount: "7.00" })];
  const family = new FakeApi(99);
  await syncAll(family, [{ config: config(50), api: source }], initialState());
  assert.deepEqual(family.created.map((item) => item.external_id).sort(), ["lmshare:10:10", "lmshare:10:9"]);
});

test("does not scan Family incrementally and preserves an unobserved split sibling", async () => {
  const source = new FakeApi(10);
  source.transactionsData = [tx(8, {
    is_split_parent: true, children: [tx(9, { tag_ids: [], split_parent_id: 8 }), tx(10, { tag_ids: [], split_parent_id: 8 })],
  }), tx(9, { tag_ids: [], split_parent_id: 8 }), tx(10, { tag_ids: [], split_parent_id: 8 })];
  const family = new FakeApi(99);
  const first = await syncAll(family, [{ config: config(50), api: source }], initialState(), { now: new Date("2026-01-03T00:00:00Z") });
  assert.equal(family.transactionCalls.length, 1);
  source.transactionsData = [tx(9, { tag_ids: [1], split_parent_id: 8, amount: "14.00", updated_at: "2026-01-03T00:00:00Z" })];
  const second = await syncAll(family, [{ config: config(50), api: source }], first.state, { now: new Date("2026-01-04T00:00:00Z") });
  assert.equal(family.transactionCalls.length, 1);
  assert.equal(second.stats.updated, 1);
  assert.equal(second.stats.deleted, 0);
  assert.equal(Object.keys(second.state.sources["10"]?.links ?? {}).length, 2);
});
