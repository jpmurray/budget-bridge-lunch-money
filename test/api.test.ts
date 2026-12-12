import assert from "node:assert/strict";
import test from "node:test";
import { LunchMoneyError } from "@lunch-money/lunch-money-js-v2";

import {
  LunchMoneyClientAdapter,
  type LunchMoneyClientLike,
  RequestTimeoutError,
  retryingFetch,
} from "../src/api.js";
import { RequestScheduler } from "../src/request-queue.js";
import type { Category, Transaction, TransactionUpdate, TransactionWrite } from "../src/types.js";

const category = (id: number, child = false): Category => ({
  id,
  name: child ? "Child" : "Groceries",
  is_group: !child,
  group_id: child ? 7 : null,
  is_income: false,
  exclude_from_budget: false,
  exclude_from_totals: false,
  ...(child
    ? {}
    : {
        children: [
          {
            id: 8,
            name: "Child",
            is_group: false,
            group_id: id,
            is_income: false,
            exclude_from_budget: false,
            exclude_from_totals: false,
          },
        ],
      }),
});

const transaction = (id: number, externalId: string | null = `external-${id}`): Transaction => ({
  id,
  date: "2026-01-02",
  amount: "12.3400",
  currency: "usd",
  payee: `Payee ${id}`,
  notes: null,
  category_id: null,
  tag_ids: [3],
  manual_account_id: 42,
  external_id: externalId,
  status: "reviewed",
  is_pending: false,
  is_split_parent: false,
  split_parent_id: null,
  is_group_parent: false,
  group_parent_id: null,
  updated_at: "2026-01-02T00:00:00.000Z",
});

const write = (externalId: string): TransactionWrite => ({
  date: "2026-01-02",
  amount: 12.34,
  currency: "usd",
  payee: "Groceries",
  manual_account_id: 42,
  external_id: externalId,
});

function fakeClient(overrides: Partial<LunchMoneyClientLike> = {}): LunchMoneyClientLike {
  return {
    user: {
      async getMe() {
        return { account_id: 123 };
      },
    },
    manualAccounts: {
      async getAll() {
        return [];
      },
    },
    categories: {
      async getAll() {
        return [category(7)];
      },
      async create() {
        return category(8, true);
      },
    },
    tags: {
      async getAll() {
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
      async updateMany() {
        return { transactions: [] };
      },
      async deleteMany() {
        return undefined;
      },
    },
    ...overrides,
  };
}

test("forwards categories, nested children, transactions, and tags", async () => {
  const api = new LunchMoneyClientAdapter(
    "unused",
    fakeClient({
      transactions: {
        async getAll() {
          return { transactions: [transaction(1)], hasMore: false };
        },
        async create() {
          return { transactions: [], skipped_duplicates: [] };
        },
        async updateMany() {
          return { transactions: [] };
        },
        async deleteMany() {
          return undefined;
        },
      },
    }),
  );
  assert.equal(await api.accountId(), 123);
  assert.deepEqual(await api.categories(), [
    {
      id: 7,
      name: "Groceries",
      is_group: true,
      group_id: null,
      is_income: false,
      exclude_from_budget: false,
      exclude_from_totals: false,
      children: [
        {
          id: 8,
          name: "Child",
          is_group: false,
          group_id: 7,
          is_income: false,
          exclude_from_budget: false,
          exclude_from_totals: false,
        },
      ],
    },
  ]);
  const expectedTransactions: Transaction[] = [
    {
      id: 1,
      date: "2026-01-02",
      amount: "12.3400",
      currency: "usd",
      payee: "Payee 1",
      notes: null,
      category_id: null,
      tag_ids: [3],
      manual_account_id: 42,
      external_id: "external-1",
      status: "reviewed",
      is_pending: false,
      is_split_parent: false,
      split_parent_id: null,
      is_group_parent: false,
      group_parent_id: null,
      updated_at: "2026-01-02T00:00:00.000Z",
    },
  ];
  assert.deepEqual(await api.transactions(), expectedTransactions);
  assert.deepEqual(await api.tags(), [{ id: 3, name: "Shared", archived_at: null }]);
  assert.deepEqual(await api.createCategory({ name: "New" }), {
    id: 8,
    name: "Child",
    is_group: false,
    group_id: 7,
    is_income: false,
    exclude_from_budget: false,
    exclude_from_totals: false,
  });
});

test("reads manual accounts from the SDK and keeps only payer account fields", async () => {
  const account = {
    id: 42,
    name: "Paid by Jordan",
    display_name: null,
    status: "active" as const,
    exclude_from_transactions: false,
  };
  let calls = 0;
  const api = new LunchMoneyClientAdapter(
    "unused",
    fakeClient({
      manualAccounts: {
        async getAll() {
          calls += 1;
          return [{ ...account, balance: "123.45" }];
        },
      },
    }),
  );

  assert.deepEqual(await api.manualAccounts(), [account]);
  assert.equal(calls, 1);
});

test("paginates transactions with the SDK page size and preserves filters", async () => {
  const requests: unknown[] = [];
  const pages = [
    { transactions: [transaction(1)], hasMore: true },
    { transactions: [transaction(2)], hasMore: false },
  ];
  const api = new LunchMoneyClientAdapter(
    "unused",
    fakeClient({
      transactions: {
        async getAll(params) {
          requests.push(params);
          const page = pages.shift();
          assert.ok(page);
          return page;
        },
        async create() {
          return { transactions: [], skipped_duplicates: [] };
        },
        async updateMany() {
          return { transactions: [] };
        },
        async deleteMany() {
          return undefined;
        },
      },
    }),
  );
  const result = await api.transactions({ manual_account_id: 42, include_pending: true });
  assert.deepEqual(
    result.map((item) => item.id),
    [1, 2],
  );
  assert.deepEqual(requests, [
    { manual_account_id: 42, include_pending: true, limit: 2000, offset: 0 },
    { manual_account_id: 42, include_pending: true, limit: 2000, offset: 2000 },
  ]);
});

test("fetches a transaction by ID and maps a Family 404 to undefined", async () => {
  const lookedUp: number[] = [];
  const api = new LunchMoneyClientAdapter(
    "unused",
    fakeClient({
      transactions: {
        async getAll() {
          return { transactions: [], hasMore: false };
        },
        async get(id) {
          lookedUp.push(id);
          return transaction(id);
        },
        async create() {
          return { transactions: [], skipped_duplicates: [] };
        },
        async updateMany() {
          return { transactions: [] };
        },
        async deleteMany() {
          return undefined;
        },
      },
    }),
  );
  assert.deepEqual(await api.transaction(17), transaction(17));
  assert.deepEqual(lookedUp, [17]);

  const missing = new LunchMoneyClientAdapter(
    "unused",
    fakeClient({
      transactions: {
        async getAll() {
          return { transactions: [], hasMore: false };
        },
        async get() {
          throw new LunchMoneyError("not found", 404);
        },
        async create() {
          return { transactions: [], skipped_duplicates: [] };
        },
        async updateMany() {
          return { transactions: [] };
        },
        async deleteMany() {
          return undefined;
        },
      },
    }),
  );
  assert.equal(await missing.transaction(404), undefined);
});

test("creates a batch and returns outcomes in request order, adopting duplicate IDs", async () => {
  let requestBody: unknown;
  const api = new LunchMoneyClientAdapter(
    "unused",
    fakeClient({
      transactions: {
        async getAll() {
          return { transactions: [], hasMore: false };
        },
        async create(data) {
          requestBody = data;
          return {
            transactions: [transaction(10, "c"), transaction(11, "a")],
            skipped_duplicates: [
              {
                reason: "duplicate_external_id",
                request_transactions_index: 1,
                existing_transaction_id: 99,
              },
            ],
          };
        },
        async updateMany() {
          return { transactions: [] };
        },
        async deleteMany() {
          return undefined;
        },
      },
    }),
  );
  const writes = [write("a"), write("b"), write("c")];
  const outcomes = await api.createTransactions(writes);
  assert.deepEqual(outcomes, [
    { externalId: "a", familyId: 11, created: true },
    { externalId: "b", familyId: 99, created: false },
    { externalId: "c", familyId: 10, created: true },
  ]);
  assert.ok(outcomes.every((outcome) => outcome.familyId !== 42));
  assert.deepEqual(requestBody, { transactions: writes });
});

test("rejects an uncorrelated create response and a skipped duplicate without an ID", async () => {
  const uncorrelated = new LunchMoneyClientAdapter(
    "unused",
    fakeClient({
      transactions: {
        async getAll() {
          return { transactions: [], hasMore: false };
        },
        async create() {
          return { transactions: [transaction(1, "other")], skipped_duplicates: [] };
        },
        async updateMany() {
          return { transactions: [] };
        },
        async deleteMany() {
          return undefined;
        },
      },
    }),
  );
  await assert.rejects(uncorrelated.createTransactions([write("wanted")]), /correlate/i);

  const missingId = new LunchMoneyClientAdapter(
    "unused",
    fakeClient({
      transactions: {
        async getAll() {
          return { transactions: [], hasMore: false };
        },
        async create() {
          return {
            transactions: [],
            skipped_duplicates: [
              { reason: "duplicate_external_id", request_transactions_index: 0 },
            ],
          };
        },
        async updateMany() {
          return { transactions: [] };
        },
        async deleteMany() {
          return undefined;
        },
      },
    }),
  );
  await assert.rejects(missingId.createTransactions([write("wanted")]), /existing transaction ID/i);
});

test("updates and deletes transactions in one official batch call each", async () => {
  const calls: unknown[] = [];
  const api = new LunchMoneyClientAdapter(
    "unused",
    fakeClient({
      transactions: {
        async getAll() {
          return { transactions: [], hasMore: false };
        },
        async create() {
          return { transactions: [], skipped_duplicates: [] };
        },
        async updateMany(data) {
          calls.push({ update: data });
          return { transactions: [] };
        },
        async deleteMany(data) {
          calls.push({ delete: data });
        },
      },
    }),
  );
  const updates: TransactionUpdate[] = [{ id: 7, write: write("a") }];
  await api.updateTransactions(updates);
  await api.deleteTransactions([7, 8]);
  assert.deepEqual(calls, [
    { update: { transactions: [{ id: 7, ...write("a") }] } },
    { delete: { ids: [7, 8] } },
  ]);
});

test("retryingFetch honors Retry-After and retries 5xx/network failures", async () => {
  const attempts: string[] = [];
  const delays: number[] = [];
  const response = await retryingFetch(
    new Request("https://example.test", { method: "POST", body: "payload" }),
    {
      fetch: async (request) => {
        if (!(request instanceof Request)) throw new Error("expected Request");
        attempts.push(await request.text());
        if (attempts.length === 1)
          return new Response("busy", { status: 429, headers: { "Retry-After": "2" } });
        if (attempts.length === 2) return new Response("down", { status: 503 });
        return new Response("ok", { status: 200 });
      },
      sleep: async (milliseconds) => {
        delays.push(milliseconds);
      },
    },
  );
  assert.equal(response.status, 200);
  assert.deepEqual(attempts, ["payload", "payload", "payload"]);
  assert.deepEqual(delays, [2000, 200]);

  const networkDelays: number[] = [];
  let networkAttempts = 0;
  await retryingFetch(new Request("https://example.test"), {
    fetch: async () => {
      networkAttempts += 1;
      if (networkAttempts < 3) throw new Error("network down");
      return new Response("ok", { status: 200 });
    },
    sleep: async (ms) => {
      networkDelays.push(ms);
    },
  });
  assert.equal(networkAttempts, 3);
  assert.deepEqual(networkDelays, [100, 200]);
});

test("retryingFetch does not retry other 4xx responses or AbortError", async () => {
  let attempts = 0;
  const delays: number[] = [];
  assert.equal(
    (
      await retryingFetch(new Request("https://example.test"), {
        fetch: async () => {
          attempts += 1;
          return new Response("bad", { status: 400 });
        },
        sleep: async (ms) => {
          delays.push(ms);
        },
      })
    ).status,
    400,
  );
  assert.equal(attempts, 1);

  attempts = 0;
  await assert.rejects(
    retryingFetch(new Request("https://example.test"), {
      fetch: async () => {
        attempts += 1;
        throw new DOMException("cancelled", "AbortError");
      },
      sleep: async (ms) => {
        delays.push(ms);
      },
    }),
    { name: "AbortError" },
  );
  assert.equal(attempts, 1);
  assert.deepEqual(delays, []);
});

test("retryingFetch schedules every retry and observes the shared pacing", async () => {
  let now = 0;
  let attempts = 0;
  const starts: number[] = [];
  const scheduler = new RequestScheduler({
    minIntervalMs: 100,
    now: () => now,
    sleep: async (milliseconds) => {
      now += milliseconds;
    },
  });
  const response = await retryingFetch(new Request("https://example.test"), {
    scheduler,
    fetch: async () => {
      starts.push(now);
      attempts += 1;
      return new Response(attempts === 1 ? "busy" : "ok", {
        status: attempts === 1 ? 503 : 200,
      });
    },
    sleep: async () => undefined,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(starts, [0, 100]);
});

test("retryingFetch bounds a stalled body and cancels its reader", async () => {
  let cancelled = 0;
  await assert.rejects(
    retryingFetch(new Request("https://example.test"), {
      timeoutMs: 10,
      fetch: async () =>
        new Response(
          new ReadableStream({
            pull() {
              // Deliberately leave the body pending.
            },
            cancel() {
              cancelled += 1;
            },
          }),
        ),
    }),
    RequestTimeoutError,
  );
  assert.equal(cancelled, 1);
});

test("retryingFetch cancels an active body when the caller aborts", async () => {
  const controller = new AbortController();
  let cancelled = 0;
  const promise = retryingFetch(new Request("https://example.test"), {
    signal: controller.signal,
    fetch: async () =>
      new Response(
        new ReadableStream({
          pull() {
            // Deliberately leave the body pending.
          },
          cancel() {
            cancelled += 1;
          },
        }),
      ),
  });
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await assert.rejects(promise, { name: "AbortError" });
  assert.equal(cancelled, 1);
});

test("retryingFetch does not call fetch for an already aborted request", async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  await assert.rejects(
    retryingFetch(new Request("https://example.test"), {
      signal: controller.signal,
      fetch: async () => {
        calls += 1;
        return new Response("unexpected");
      },
    }),
    { name: "AbortError" },
  );
  assert.equal(calls, 0);
});

test("retryingFetch aborts while waiting between retries", async () => {
  const controller = new AbortController();
  let release!: () => void;
  const pendingSleep = new Promise<void>((resolve) => {
    release = resolve;
  });
  const promise = retryingFetch(new Request("https://example.test"), {
    signal: controller.signal,
    fetch: async () => new Response("busy", { status: 503 }),
    sleep: async () => pendingSleep,
  });
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await assert.rejects(promise, { name: "AbortError" });
  release();
});
