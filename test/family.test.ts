import assert from "node:assert/strict";
import test from "node:test";
import { familyTransactionsForSync } from "../src/family.js";
import {
  type Id,
  TRANSACTION_PAGE_SIZE,
  type Transaction,
  type TransactionFilters,
} from "../src/types.js";

const familyAccountId = 42;
const accountFilters = { manual_account_id: familyAccountId, include_group_children: true };

function transaction(id: Id): Transaction {
  return {
    id,
    date: "2026-01-02",
    amount: "12.34",
    currency: "usd",
    payee: "Example",
    notes: null,
    category_id: null,
    tag_ids: [],
    manual_account_id: familyAccountId,
    external_id: `lmbridge:100:${id}`,
    status: "reviewed",
    is_pending: false,
    is_split_parent: false,
    split_parent_id: null,
    is_group_parent: false,
    group_parent_id: null,
    updated_at: "2026-01-02T00:00:00.000Z",
  };
}

function fakeFamily(available: Transaction[]) {
  const listCalls: Array<TransactionFilters | undefined> = [];
  const lookupCalls: Id[] = [];
  return {
    listCalls,
    lookupCalls,
    async transactions(filters?: TransactionFilters) {
      listCalls.push(filters);
      return available;
    },
    async transaction(id: Id) {
      lookupCalls.push(id);
      return available.find((item) => item.id === id);
    },
  };
}

test("a full Family audit lists the account even without saved links", async () => {
  const available = [transaction(1), { ...transaction(2), group_parent_id: 1 }];
  const family = fakeFamily(available);
  const result = await familyTransactionsForSync(family, familyAccountId, true, new Set(), 0);

  assert.deepEqual(result, available);
  assert.deepEqual(family.listCalls, [accountFilters]);
  assert.deepEqual(family.lookupCalls, []);
});

test("an incremental sync with no touched links makes no Family transaction requests", async () => {
  const family = fakeFamily([transaction(1)]);
  const result = await familyTransactionsForSync(family, familyAccountId, false, new Set(), 200);

  assert.deepEqual(result, []);
  assert.deepEqual(family.listCalls, []);
  assert.deepEqual(family.lookupCalls, []);
});

test("a small incremental sync looks up touched IDs and skips missing records", async () => {
  const found = transaction(1);
  const family = fakeFamily([found, transaction(99)]);
  const ids = Array.from({ length: 9 }, (_, index) => index + 1);
  const result = await familyTransactionsForSync(family, familyAccountId, false, new Set(ids), 99);

  assert.deepEqual(result, [found]);
  assert.deepEqual(family.listCalls, []);
  assert.deepEqual(family.lookupCalls, ids);
});

test("a large incremental sync lists the account and keeps only touched IDs in link order", async () => {
  const first = transaction(1);
  const second = transaction(2);
  const family = fakeFamily([second, transaction(99), first]);
  const ids = new Set(Array.from({ length: 10 }, (_, index) => index + 1));
  const result = await familyTransactionsForSync(family, familyAccountId, false, ids, 99);

  assert.deepEqual(result, [first, second]);
  assert.deepEqual(family.listCalls, [accountFilters]);
  assert.deepEqual(family.lookupCalls, []);
});

test("an incremental sync uses individual requests when the estimated page count is as high", async () => {
  const found = transaction(1);
  const family = fakeFamily([found]);
  const ids = Array.from({ length: 10 }, (_, index) => index + 1);
  const linkCount = TRANSACTION_PAGE_SIZE * (ids.length - 1) + 1;
  const result = await familyTransactionsForSync(
    family,
    familyAccountId,
    false,
    new Set(ids),
    linkCount,
  );

  assert.deepEqual(result, [found]);
  assert.deepEqual(family.listCalls, []);
  assert.deepEqual(family.lookupCalls, ids);
});
