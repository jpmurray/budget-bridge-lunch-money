import assert from "node:assert/strict";
import test from "node:test";
import { syncAll } from "../src/sync.js";
import type {
  Category,
  CategoryWrite,
  Id,
  LunchMoneyApi,
  SharedTag,
  SourceConfig,
  SyncOperation,
  SyncState,
  Transaction,
  TransactionFilters,
  TransactionWrite,
} from "../src/types.js";

class FakeApi implements LunchMoneyApi {
  nextId = 1000;
  transactionsData: Transaction[] = [];
  created: TransactionWrite[] = [];
  updated: Array<{ id: Id; write: Partial<TransactionWrite> }> = [];
  deleted: Id[] = [];
  transactionCalls: Array<TransactionFilters | undefined> = [];
  transactionLookups: Id[] = [];
  createBatchSizes: number[] = [];
  updateBatchSizes: number[] = [];
  deleteBatchSizes: number[] = [];
  failCreateBatch?: number;
  failUpdateBatch?: number;
  failDeleteBatch?: number;
  adoptExternalIds = new Set<string>();
  constructor(
    readonly id: Id,
    public categoryData: Category[] = [],
    public tagData: SharedTag[] = [{ id: 1, name: "Shared" }],
  ) {}
  async accountId() {
    return this.id;
  }
  async manualAccounts() {
    return [];
  }
  async categories() {
    return this.categoryData;
  }
  async createCategory(input: CategoryWrite) {
    const category = {
      id: ++this.nextId,
      is_group: false,
      group_id: null,
      is_income: false,
      exclude_from_budget: false,
      exclude_from_totals: false,
      ...input,
    } as Category;
    this.categoryData.push(category);
    return category;
  }
  async tags() {
    return this.tagData;
  }
  async transactions(filters?: TransactionFilters) {
    this.transactionCalls.push(filters);
    return this.transactionsData.filter((transaction) => {
      if (this.deleted.includes(transaction.id)) return false;
      if (
        filters?.manual_account_id !== undefined &&
        transaction.manual_account_id !== filters.manual_account_id
      )
        return false;
      if (
        filters?.tag_id !== undefined &&
        !(transaction.tag_ids?.includes(Number(filters.tag_id)) ?? false)
      )
        return false;
      if (
        filters?.updated_since !== undefined &&
        transaction.updated_at < String(filters.updated_since)
      )
        return false;
      if (
        filters?.include_group_children !== true &&
        transaction.group_parent_id !== null &&
        transaction.group_parent_id !== undefined
      )
        return false;
      return true;
    });
  }
  async transaction(id: Id) {
    this.transactionLookups.push(id);
    return this.transactionsData.find(
      (transaction) => transaction.id === id && !this.deleted.includes(transaction.id),
    );
  }
  async createTransactions(writes: TransactionWrite[]) {
    this.createBatchSizes.push(writes.length);
    if (this.failCreateBatch === this.createBatchSizes.length)
      throw new Error("injected create failure");
    return writes.map((write) => {
      const externalId = write.external_id;
      if (typeof externalId !== "string") throw new Error("test write is missing external_id");
      if (this.adoptExternalIds.has(externalId)) {
        const existing = this.transactionsData.find((item) => item.external_id === externalId);
        return {
          externalId,
          familyId: existing?.id ?? ++this.nextId,
          created: false,
        };
      }
      this.created.push(write);
      const transaction = {
        id: ++this.nextId,
        updated_at: "2026-01-01T00:00:00Z",
        ...write,
      } as Transaction;
      this.transactionsData.push(transaction);
      return { externalId, familyId: transaction.id, created: true };
    });
  }
  async updateTransactions(updates: Array<{ id: Id; write: TransactionWrite }>) {
    this.updateBatchSizes.push(updates.length);
    if (this.failUpdateBatch === this.updateBatchSizes.length)
      throw new Error("injected update failure");
    for (const update of updates) {
      this.updated.push(update);
      const index = this.transactionsData.findIndex((transaction) => transaction.id === update.id);
      if (index >= 0)
        this.transactionsData[index] = {
          ...this.transactionsData[index],
          ...update.write,
        } as Transaction;
    }
  }
  async deleteTransactions(ids: Id[]) {
    this.deleteBatchSizes.push(ids.length);
    if (this.failDeleteBatch === this.deleteBatchSizes.length)
      throw new Error("injected delete failure");
    this.deleted.push(...ids);
  }
}

const config = (familyAccountId: Id): SourceConfig => ({
  name: "private",
  token: "token",
  familyAccountId,
});
const tx = (id: Id, extra: Partial<Transaction> = {}): Transaction => ({
  id,
  date: "2026-01-02",
  amount: "12.00",
  currency: "cad",
  payee: "Shop",
  notes: "note",
  category_id: null,
  manual_account_id: null,
  external_id: null,
  tag_ids: [1],
  is_pending: false,
  is_split_parent: false,
  split_parent_id: null,
  is_group_parent: false,
  group_parent_id: null,
  status: "reviewed",
  updated_at: "2026-01-02T00:00:00Z",
  ...extra,
});
const initialState = () => ({ version: 1 as const, sources: {} });
const legacyBinding = { familyBudgetId: 99, familyAccountId: 50, sharedTag: "Shared" };
const defaultBinding = { ...legacyBinding, sharedTagId: 1, shareNotes: true };

test("creates a copy and is idempotent", async () => {
  const source = new FakeApi(10);
  source.transactionsData = [tx(7)];
  const family = new FakeApi(99);
  const first = await syncAll(family, [{ config: config(50), api: source }], initialState(), {
    now: new Date("2026-01-03T00:00:00Z"),
  });
  assert.equal(first.stats.created, 1);
  assert.equal(first.state.sources["10"]?.cursor, "2026-01-02T23:59:59.000Z");
  assert.deepEqual(source.transactionCalls[0], {
    tag_id: 1,
    include_split_parents: true,
    include_group_children: true,
    include_children: true,
  });
  const second = await syncAll(family, [{ config: config(50), api: source }], first.state, {
    now: new Date("2026-01-03T00:01:00Z"),
  });
  assert.equal(second.stats.unchanged, 0);
  assert.equal(second.stats.updated, 0);
  assert.equal(family.created.length, 1);
  assert.equal(family.transactionCalls.length, 1);
  assert.deepEqual(source.transactionCalls[1], {
    updated_since: "2026-01-02T23:59:59.000Z",
    include_split_parents: true,
    include_group_children: true,
    include_children: true,
  });
});

test("namespaces identical transaction IDs by source account", async () => {
  const one = new FakeApi(10);
  one.transactionsData = [tx(7)];
  const two = new FakeApi(20);
  two.transactionsData = [tx(7)];
  const family = new FakeApi(99);
  const result = await syncAll(
    family,
    [
      { config: config(50), api: one },
      { config: config(60), api: two },
    ],
    initialState(),
  );
  assert.deepEqual(family.created.map((item) => item.external_id).sort(), [
    "lmbridge:10:7",
    "lmbridge:20:7",
  ]);
  assert.equal(Object.keys(result.state.sources).length, 2);
});

test("matches a configured tag case-insensitively and rejects Family as its own source", async () => {
  const source = new FakeApi(10, [], [{ id: 4, name: "hOuSeHoLd" }]);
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
  await assert.rejects(
    syncAll(
      family,
      [
        { config: config(50), api: new FakeApi(10) },
        { config: { ...config(60), name: "other" }, api: new FakeApi(10) },
      ],
      initialState(),
    ),
    /Duplicate source budget/,
  );
});

test("rejects missing, archived, and ambiguous sharing tags before reconciliation", async () => {
  const active = { id: 1, name: "sHaReD" };
  const archived = { id: 2, name: "Shared", archived_at: "2026-01-01T00:00:00Z" };
  const cases = [
    { tags: [{ id: 3, name: "Other" }], error: /missing the 'Shared' tag/ },
    { tags: [archived], error: /archived 'Shared' tag/ },
    { tags: [active, { id: 2, name: "Shared" }], error: /ambiguous matches/ },
    { tags: [active, archived], error: /ambiguous matches/ },
  ];
  for (const { tags, error } of cases) {
    const source = new FakeApi(10, [], tags);
    const family = new FakeApi(99);
    const state: SyncState = {
      version: 1,
      sources: { "10": { binding: defaultBinding, cursor: "2026-01-01T00:00:00Z", links: {} } },
    };
    await assert.rejects(syncAll(family, [{ config: config(50), api: source }], state), error);
    assert.deepEqual(source.transactionCalls, []);
    assert.deepEqual(family.transactionCalls, []);
  }
});

test("updates a changed transaction and removes a tag incrementally", async () => {
  const source = new FakeApi(10);
  source.transactionsData = [tx(7)];
  const family = new FakeApi(99);
  const first = await syncAll(family, [{ config: config(50), api: source }], initialState(), {
    now: new Date("2026-01-03T00:00:00Z"),
  });
  source.transactionsData = [tx(7, { amount: "13.00", updated_at: "2026-01-03T00:00:00Z" })];
  const second = await syncAll(family, [{ config: config(50), api: source }], first.state, {
    now: new Date("2026-01-04T00:00:00Z"),
  });
  assert.equal(second.stats.updated, 1);
  source.transactionsData = [tx(7, { tag_ids: [], updated_at: "2026-01-04T00:00:00Z" })];
  const third = await syncAll(family, [{ config: config(50), api: source }], second.state, {
    now: new Date("2026-01-05T00:00:00Z"),
  });
  assert.equal(third.stats.deleted, 1);
  assert.deepEqual(third.state.sources["10"]?.links, {});
});

test("a large incremental change scans Family without expanding reconciliation", async () => {
  const source = new FakeApi(10);
  source.transactionsData = Array.from({ length: 11 }, (_, index) => tx(index + 1));
  const family = new FakeApi(99);
  const sources = [{ config: config(50), api: source }];
  const first = await syncAll(family, sources, initialState(), {
    now: new Date("2026-01-03T00:00:00Z"),
  });
  const links = first.state.sources["10"]?.links;
  assert.ok(links);
  assert.equal(Object.keys(links).length, 11);
  const foreign = family.transactionsData.find(
    (item) => item.id === links["lmbridge:10:2"]?.familyId,
  );
  assert.ok(foreign);
  foreign.external_id = "lmbridge:20:2";
  const unrelated = tx(2000, { external_id: "lmbridge:10:99", manual_account_id: 50 });
  family.transactionsData.push(unrelated);

  source.transactionsData = source.transactionsData.map((item) =>
    item.id <= 10
      ? {
          ...item,
          amount: "13.00",
          tag_ids: item.id === 1 ? [] : item.tag_ids,
          updated_at: "2026-01-03T00:00:00Z",
        }
      : item,
  );
  const second = await syncAll(family, sources, first.state, {
    now: new Date("2026-01-04T00:00:00Z"),
  });
  const query = { manual_account_id: 50, include_group_children: true };
  assert.deepEqual(family.transactionCalls, [query, query]);
  assert.deepEqual(family.transactionLookups, []);
  assert.equal(source.transactionCalls[1]?.updated_since, first.state.sources["10"]?.cursor);
  assert.equal(second.stats.created, 1);
  assert.equal(second.stats.updated, 8);
  assert.deepEqual(family.deleted, [links["lmbridge:10:1"]?.familyId]);
  assert.ok(family.transactionsData.includes(foreign));
  assert.ok(family.transactionsData.includes(unrelated));
  assert.notEqual(second.state.sources["10"]?.links["lmbridge:10:2"]?.familyId, foreign.id);
  assert.deepEqual(second.state.sources["10"]?.links["lmbridge:10:11"], links["lmbridge:10:11"]);
});

test("full run removes a family copy whose source transaction disappeared", async () => {
  const source = new FakeApi(10);
  source.transactionsData = [tx(7)];
  const family = new FakeApi(99);
  const first = await syncAll(family, [{ config: config(50), api: source }], initialState());
  source.transactionsData = [];
  const second = await syncAll(family, [{ config: config(50), api: source }], first.state, {
    full: true,
  });
  assert.equal(second.stats.deleted, 1);
  assert.equal(
    family.transactionsData.filter((item) => !family.deleted.includes(item.id)).length,
    0,
  );
});

test("full run only deletes unlinked Family orphans with canonical IDs for this source", async () => {
  const source = new FakeApi(10);
  const family = new FakeApi(99);
  const ignoredIds = [
    "lmbridge:10:",
    "lmbridge:10:0",
    "lmbridge:10:-7",
    "lmbridge:10:+7",
    "lmbridge:10:07",
    "lmbridge:10:7.0",
    "lmbridge:10:7e0",
    "lmbridge:10:0x7",
    "lmbridge:10: 7",
    "lmbridge:10:7\n",
    "lmbridge:10:7:8",
    "lmbridge:10:9007199254740992",
    "lmbridge:100:7",
    "user-owned",
  ];
  family.transactionsData = [
    ...ignoredIds.map((id, index) => tx(100 + index, { external_id: id, manual_account_id: 50 })),
    tx(700, { external_id: "lmbridge:10:7", manual_account_id: 51 }),
    tx(701, { external_id: "lmbridge:10:7", manual_account_id: 50 }),
    tx(702, { external_id: "lmbridge:10:9007199254740991", manual_account_id: 50 }),
  ];

  const result = await syncAll(family, [{ config: config(50), api: source }], initialState(), {
    full: true,
  });

  assert.equal(result.stats.deleted, 2);
  assert.deepEqual(family.deleted, [701, 702]);
});

test("full Family scans include grouped children so orphaned copies are removed", async () => {
  const source = new FakeApi(10);
  source.transactionsData = [tx(7)];
  const family = new FakeApi(99);
  const first = await syncAll(family, [{ config: config(50), api: source }], initialState());
  const copy = family.transactionsData.find((item) => item.external_id === "lmbridge:10:7");
  assert.ok(copy);
  copy.group_parent_id = 900;
  source.transactionsData = [];

  const result = await syncAll(family, [{ config: config(50), api: source }], first.state, {
    full: true,
  });

  assert.equal(result.stats.deleted, 1);
  assert.deepEqual(family.transactionCalls.at(-1), {
    manual_account_id: 50,
    include_group_children: true,
  });
});

test("rejects changed destinations before any mutation in every run mode", async () => {
  const source = new FakeApi(10);
  source.transactionsData = [tx(7)];
  const originalFamily = new FakeApi(99);
  const first = await syncAll(
    originalFamily,
    [{ config: config(50), api: source }],
    initialState(),
  );

  for (const options of [{}, { full: true }, { dryRun: true }]) {
    const family = new FakeApi(100);
    await assert.rejects(
      syncAll(family, [{ config: config(50), api: source }], first.state, options),
      /Family budget.*separate --state/,
    );
    assert.equal(family.created.length, 0);
    assert.equal(family.updated.length, 0);
    assert.equal(family.deleted.length, 0);
  }

  for (const options of [{}, { full: true }, { dryRun: true }]) {
    const family = new FakeApi(99);
    await assert.rejects(
      syncAll(
        family,
        [{ config: { ...config(51), name: "changed-account" }, api: source }],
        first.state,
        options,
      ),
      /manual account.*separate --state/,
    );
    assert.equal(family.created.length, 0);
    assert.equal(family.updated.length, 0);
    assert.equal(family.deleted.length, 0);
  }
});

test("a later destination mismatch prevents earlier sources from mutating", async () => {
  const one = new FakeApi(10);
  one.transactionsData = [tx(7)];
  const two = new FakeApi(20);
  two.transactionsData = [tx(8)];
  const family = new FakeApi(99);
  const first = await syncAll(
    family,
    [
      { config: config(50), api: one },
      { config: { ...config(60), name: "second" }, api: two },
    ],
    initialState(),
  );
  const created = family.created.length;
  one.transactionsData = [tx(7, { amount: "13.00", updated_at: "2026-01-03T00:00:00Z" })];

  await assert.rejects(
    syncAll(
      family,
      [
        { config: config(50), api: one },
        { config: { ...config(61), name: "second" }, api: two },
      ],
      first.state,
      { full: true },
    ),
    /manual account.*separate --state/,
  );
  assert.equal(family.created.length, created);
  assert.equal(family.updated.length, 0);
  assert.equal(family.deleted.length, 0);
});

test("legacy state forces one full run and then becomes incremental", async () => {
  for (const binding of [undefined, legacyBinding]) {
    const source = new FakeApi(10);
    source.transactionsData = [tx(7)];
    const family = new FakeApi(99);
    const legacy: SyncState = {
      version: 1,
      sources: {
        "10": { cursor: "2026-01-01T00:00:00Z", links: {}, ...(binding ? { binding } : {}) },
      },
    };
    const first = await syncAll(family, [{ config: config(50), api: source }], legacy, {
      now: new Date("2026-01-03T00:00:00Z"),
    });
    assert.equal(source.transactionCalls[0]?.tag_id, 1);
    assert.equal(source.transactionCalls[0]?.updated_since, undefined);
    assert.deepEqual(first.state.sources["10"]?.binding, defaultBinding);

    source.transactionsData = [tx(7, { amount: "13.00", updated_at: "2026-01-03T00:00:00Z" })];
    const second = await syncAll(family, [{ config: config(50), api: source }], first.state, {
      now: new Date("2026-01-04T00:00:00Z"),
    });
    assert.equal(source.transactionCalls[1]?.updated_since, "2026-01-02T23:59:59.000Z");
    assert.equal(second.stats.updated, 1);
  }
});

test("fresh and legacy partial checkpoints bind the destination without a cursor", async () => {
  for (const legacy of [false, true]) {
    const source = new FakeApi(10);
    source.transactionsData = Array.from({ length: 101 }, (_, index) =>
      tx(index + 1, { updated_at: "2026-01-03T00:00:00Z" }),
    );
    const family = new FakeApi(99);
    family.failCreateBatch = 2;
    const state: SyncState = legacy
      ? { version: 1, sources: { "10": { cursor: "2026-01-01T00:00:00Z", links: {} } } }
      : initialState();
    const checkpoints: SyncState[] = [];
    await assert.rejects(
      syncAll(family, [{ config: config(50), api: source }], state, {
        now: new Date("2026-01-04T00:00:00Z"),
        onCheckpoint: async (snapshot) => {
          checkpoints.push(snapshot);
        },
      }),
      /injected create/,
    );
    assert.equal(checkpoints.length, 2);
    assert.deepEqual(checkpoints[0]?.sources["10"], { binding: legacyBinding, links: {} });
    assert.deepEqual(checkpoints[1]?.sources["10"]?.binding, legacyBinding);
    assert.equal(checkpoints[1]?.sources["10"]?.cursor, undefined);
    assert.equal(Object.keys(checkpoints[1]?.sources["10"]?.links ?? {}).length, 100);
  }
});

test("a changed sharing tag reconciles fully and binds only after success", async () => {
  const source = new FakeApi(10);
  source.transactionsData = [tx(7)];
  const family = new FakeApi(99);
  const first = await syncAll(family, [{ config: config(50), api: source }], initialState());
  source.tagData = [{ id: 2, name: "Household" }];
  source.transactionsData = [tx(8, { tag_ids: [2] })];
  family.failCreateBatch = 2;

  await assert.rejects(
    syncAll(family, [{ config: config(50), api: source }], first.state, {
      sharedTag: "Household",
      onCheckpoint: async () => undefined,
    }),
    /injected create/,
  );
  assert.equal(first.state.sources["10"]?.binding?.sharedTag, "Shared");
  assert.equal(first.state.sources["10"]?.cursor !== undefined, true);

  delete family.failCreateBatch;
  const retry = await syncAll(family, [{ config: config(50), api: source }], first.state, {
    sharedTag: "Household",
  });
  assert.equal(retry.stats.created, 1);
  assert.equal(retry.stats.deleted, 1);
  assert.equal(retry.state.sources["10"]?.binding?.sharedTag, "Household");
  assert.equal(source.transactionCalls.at(-1)?.tag_id, 2);
});

test("a case-only sharing tag change remains incremental", async () => {
  const source = new FakeApi(10);
  source.transactionsData = [tx(7)];
  const family = new FakeApi(99);
  const first = await syncAll(family, [{ config: config(50), api: source }], initialState(), {
    now: new Date("2026-01-03T00:00:00Z"),
  });
  source.transactionsData = [tx(7, { amount: "13.00", updated_at: "2026-01-03T00:00:00Z" })];
  const second = await syncAll(family, [{ config: config(50), api: source }], first.state, {
    sharedTag: "sHaReD",
    now: new Date("2026-01-04T00:00:00Z"),
  });
  assert.equal(source.transactionCalls[1]?.updated_since, "2026-01-02T23:59:59.000Z");
  assert.equal(source.transactionCalls[1]?.tag_id, undefined);
  assert.equal(second.stats.updated, 1);
});

test("recreating the same sharing tag under a new ID forces a full reconciliation", async () => {
  const source = new FakeApi(10);
  source.transactionsData = [tx(7)];
  const family = new FakeApi(99);
  const sources = [{ config: config(50), api: source }];
  const first = await syncAll(family, sources, initialState());

  source.tagData = [{ id: 2, name: "Shared" }];
  source.transactionsData = [tx(7), tx(8, { tag_ids: [2] })];
  const second = await syncAll(family, sources, first.state);

  assert.equal(source.transactionCalls.at(-1)?.tag_id, 2);
  assert.equal(source.transactionCalls.at(-1)?.updated_since, undefined);
  assert.equal(second.stats.created, 1);
  assert.equal(second.stats.deleted, 1);
  assert.deepEqual(second.state.sources["10"]?.binding, { ...defaultBinding, sharedTagId: 2 });
});

test("a failed tag migration retries fully or reverts without becoming incremental", async () => {
  for (const retryTag of ["Shared", "Household"] as const) {
    const source = new FakeApi(10);
    source.transactionsData = [tx(7)];
    const family = new FakeApi(99);
    const first = await syncAll(family, [{ config: config(50), api: source }], initialState());

    source.tagData = [{ id: 2, name: "Household" }];
    source.transactionsData = Array.from({ length: 101 }, (_, index) =>
      tx(index + 8, { tag_ids: [2] }),
    );
    family.failCreateBatch = 3;
    const checkpoints: SyncState[] = [];
    await assert.rejects(
      syncAll(family, [{ config: config(50), api: source }], first.state, {
        sharedTag: "Household",
        onCheckpoint: async (snapshot) => {
          checkpoints.push(snapshot);
        },
      }),
      /injected create/,
    );
    assert.equal(checkpoints.length, 2);
    assert.deepEqual(checkpoints[0]?.sources["10"], {
      binding: first.state.sources["10"]?.binding,
      links: first.state.sources["10"]?.links,
    });
    assert.deepEqual(checkpoints[1]?.sources["10"]?.binding, defaultBinding);
    assert.equal(checkpoints[1]?.sources["10"]?.cursor, undefined);
    assert.equal(Object.keys(checkpoints[1]?.sources["10"]?.links ?? {}).length, 101);

    delete family.failCreateBatch;
    if (retryTag === "Shared") {
      source.tagData = [{ id: 1, name: "Shared" }];
      source.transactionsData = [tx(7)];
    }
    const retry = await syncAll(
      family,
      [{ config: config(50), api: source }],
      checkpoints[1] as SyncState,
      { sharedTag: retryTag },
    );
    assert.equal(source.transactionCalls.at(-1)?.updated_since, undefined);
    assert.equal(source.transactionCalls.at(-1)?.tag_id, retryTag === "Shared" ? 1 : 2);
    if (retryTag === "Shared") {
      assert.equal(retry.stats.deleted, 100);
      assert.equal(
        family.transactionsData.filter((item) => !family.deleted.includes(item.id)).length,
        1,
      );
      assert.equal(retry.state.sources["10"]?.binding?.sharedTag, "Shared");
    } else {
      assert.equal(retry.stats.created, 1);
      assert.equal(retry.stats.deleted, 1);
      assert.deepEqual(retry.state.sources["10"]?.binding, {
        ...defaultBinding,
        sharedTag: "Household",
        sharedTagId: 2,
      });
      assert.equal(retry.state.sources["10"]?.cursor !== undefined, true);
      assert.equal(
        family.transactionsData.filter((item) => !family.deleted.includes(item.id)).length,
        101,
      );
    }
  }
});

test("changed-tag dry runs plan reconciliation without changing state or APIs", async () => {
  const source = new FakeApi(10);
  source.transactionsData = [tx(7)];
  const family = new FakeApi(99);
  const first = await syncAll(family, [{ config: config(50), api: source }], initialState());
  source.tagData = [{ id: 2, name: "Household" }];
  source.transactionsData = [tx(8, { tag_ids: [2] })];
  const inputState = structuredClone(first.state);
  const familyBefore = structuredClone(family.transactionsData);
  const operations: SyncOperation[] = [];
  const result = await syncAll(family, [{ config: config(50), api: source }], inputState, {
    sharedTag: "Household",
    dryRun: true,
    onOperation: (operation) => operations.push(operation),
  });
  assert.ok(operations.some((operation) => operation.kind === "create"));
  assert.ok(operations.some((operation) => operation.kind === "delete"));
  assert.deepEqual(result.state, inputState);
  assert.deepEqual(inputState, first.state);
  assert.deepEqual(family.transactionsData, familyBefore);
  assert.equal(family.created.length, 1);
  assert.equal(family.updated.length, 0);
  assert.equal(family.deleted.length, 0);
});

test("never mutates a linked Family transaction after ownership changes", async () => {
  for (const full of [false, true]) {
    for (const changedField of ["external_id", "manual_account_id"] as const) {
      const source = new FakeApi(10);
      source.transactionsData = [tx(7)];
      const family = new FakeApi(99);
      const first = await syncAll(family, [{ config: config(50), api: source }], initialState(), {
        now: new Date("2026-01-03T00:00:00Z"),
      });
      const target = family.transactionsData[0];
      assert.ok(target);
      if (changedField === "external_id") target.external_id = "user-owned";
      else target.manual_account_id = 999;
      source.transactionsData = [tx(7, { amount: "13.00", updated_at: "2026-01-03T00:00:00Z" })];
      const result = await syncAll(family, [{ config: config(50), api: source }], first.state, {
        full,
        now: new Date("2026-01-04T00:00:00Z"),
      });
      assert.equal(family.updated.length, 0);
      assert.equal(family.deleted.length, 0);
      assert.equal(target.amount, "12");
      assert.equal(result.stats.created, 1, `${full ? "full" : "incremental"}/${changedField}`);
    }
  }
});

test("never deletes a linked Family transaction after ownership changes", async () => {
  for (const full of [false, true]) {
    for (const changedField of ["external_id", "manual_account_id"] as const) {
      const source = new FakeApi(10);
      source.transactionsData = [tx(7)];
      const family = new FakeApi(99);
      const first = await syncAll(family, [{ config: config(50), api: source }], initialState(), {
        now: new Date("2026-01-03T00:00:00Z"),
      });
      const target = family.transactionsData[0];
      assert.ok(target);
      if (changedField === "external_id") target.external_id = "user-owned";
      else target.manual_account_id = 999;
      source.transactionsData = [tx(7, { tag_ids: [], updated_at: "2026-01-03T00:00:00Z" })];
      const result = await syncAll(family, [{ config: config(50), api: source }], first.state, {
        full,
        now: new Date("2026-01-04T00:00:00Z"),
      });
      assert.equal(result.stats.deleted, 0);
      assert.equal(family.deleted.length, 0);
      assert.equal(family.transactionsData.includes(target), true);
    }
  }
});

test("malformed and foreign saved links cannot authorize Family deletions", async () => {
  for (const full of [false, true]) {
    const source = new FakeApi(10);
    source.transactionsData = [tx(7, { tag_ids: [] })];
    const family = new FakeApi(99);
    const externalIds = ["lmbridge:10:07", "lmbridge:20:7", "user-owned"];
    family.transactionsData = externalIds.map((id, index) =>
      tx(700 + index, { external_id: id, manual_account_id: 50 }),
    );
    const state: SyncState = {
      version: 1,
      sources: {
        "10": {
          cursor: "2026-01-01T00:00:00Z",
          binding: defaultBinding,
          links: Object.fromEntries(
            externalIds.map((id, index) => [id, { familyId: 700 + index, rootId: 7 }]),
          ),
        },
      },
    };

    const result = await syncAll(family, [{ config: config(50), api: source }], state, { full });

    assert.equal(result.stats.deleted, 0);
    assert.deepEqual(family.deleted, []);
  }
});

test("regrouping and ungrouping preserve one copy and update its root link", async () => {
  const source = new FakeApi(10);
  source.transactionsData = [tx(7)];
  const family = new FakeApi(99);
  const first = await syncAll(family, [{ config: config(50), api: source }], initialState());
  source.transactionsData = [
    tx(8, {
      tag_ids: [1],
      is_group_parent: true,
      children: [tx(7, { tag_ids: [], group_parent_id: 8 })],
    }),
    tx(7, { tag_ids: [], group_parent_id: 8 }),
  ];
  const grouped = await syncAll(family, [{ config: config(50), api: source }], first.state, {
    full: true,
  });
  assert.equal(grouped.stats.deleted, 0);
  assert.equal(
    family.transactionsData.filter((item) => !family.deleted.includes(item.id)).length,
    1,
  );
  assert.equal(grouped.state.sources["10"]?.links["lmbridge:10:7"]?.rootId, 8);

  source.transactionsData = [tx(7)];
  const ungrouped = await syncAll(family, [{ config: config(50), api: source }], grouped.state, {
    full: true,
  });
  assert.equal(ungrouped.stats.deleted, 0);
  assert.equal(
    family.transactionsData.filter((item) => !family.deleted.includes(item.id)).length,
    1,
  );
  assert.equal(ungrouped.state.sources["10"]?.links["lmbridge:10:7"]?.rootId, 7);
});

test("incremental ungrouping removes a child that only inherited Shared", async () => {
  const source = new FakeApi(10);
  source.transactionsData = [
    tx(8, {
      tag_ids: [1],
      is_group_parent: true,
      children: [tx(7, { tag_ids: [], group_parent_id: 8 })],
    }),
  ];
  const family = new FakeApi(99);
  const first = await syncAll(family, [{ config: config(50), api: source }], initialState(), {
    now: new Date("2026-01-03T00:00:00Z"),
  });
  assert.equal(first.stats.created, 1);
  assert.equal(first.state.sources["10"]?.links["lmbridge:10:7"]?.rootId, 8);

  source.transactionsData = [
    tx(7, { tag_ids: [], group_parent_id: null, updated_at: "2026-01-03T00:00:00Z" }),
  ];
  const ungrouped = await syncAll(family, [{ config: config(50), api: source }], first.state, {
    now: new Date("2026-01-04T00:00:00Z"),
  });

  assert.equal(ungrouped.stats.deleted, 1);
  assert.deepEqual(ungrouped.state.sources["10"]?.links, {});
  assert.equal(
    family.transactionsData.filter((item) => !family.deleted.includes(item.id)).length,
    0,
  );
});

test("creates and maps a grouped category", async () => {
  const source = new FakeApi(10, [
    {
      id: 2,
      name: "Food",
      is_group: true,
      group_id: null,
      is_income: false,
      exclude_from_budget: false,
      exclude_from_totals: false,
    },
    {
      id: 3,
      name: "Groceries",
      is_group: false,
      group_id: 2,
      is_income: false,
      exclude_from_budget: false,
      exclude_from_totals: false,
    },
  ]);
  source.transactionsData = [tx(7, { category_id: 3 })];
  const family = new FakeApi(99);
  const result = await syncAll(family, [{ config: config(50), api: source }], initialState());
  assert.equal(family.categoryData.length, 2);
  const copy = family.transactionsData.find((item) => item.external_id === "lmbridge:10:7");
  const child = family.categoryData.find((category) => category.name === "Groceries");
  assert.equal(copy?.category_id, child?.id);
  assert.equal(result.stats.created, 1);
});

test("flattens a tagged split parent into child transactions", async () => {
  const source = new FakeApi(10);
  source.transactionsData = [
    tx(8, {
      tag_ids: [1],
      is_split_parent: true,
      children: [tx(9, { tag_ids: [], amount: "5.00" }), tx(10, { tag_ids: [], amount: "7.00" })],
    }),
    tx(9, { tag_ids: [], split_parent_id: 8, amount: "5.00" }),
    tx(10, { tag_ids: [], split_parent_id: 8, amount: "7.00" }),
  ];
  const family = new FakeApi(99);
  await syncAll(family, [{ config: config(50), api: source }], initialState());
  assert.deepEqual(family.created.map((item) => item.external_id).sort(), [
    "lmbridge:10:10",
    "lmbridge:10:9",
  ]);
});

test("does not scan Family incrementally and preserves an unobserved split sibling", async () => {
  const source = new FakeApi(10);
  source.transactionsData = [
    tx(8, {
      is_split_parent: true,
      children: [
        tx(9, { tag_ids: [], split_parent_id: 8 }),
        tx(10, { tag_ids: [], split_parent_id: 8 }),
      ],
    }),
    tx(9, { tag_ids: [], split_parent_id: 8 }),
    tx(10, { tag_ids: [], split_parent_id: 8 }),
  ];
  const family = new FakeApi(99);
  const first = await syncAll(family, [{ config: config(50), api: source }], initialState(), {
    now: new Date("2026-01-03T00:00:00Z"),
  });
  assert.equal(family.transactionCalls.length, 1);
  source.transactionsData = [
    tx(9, {
      tag_ids: [1],
      split_parent_id: 8,
      amount: "14.00",
      updated_at: "2026-01-03T00:00:00Z",
    }),
  ];
  const second = await syncAll(family, [{ config: config(50), api: source }], first.state, {
    now: new Date("2026-01-04T00:00:00Z"),
  });
  assert.equal(family.transactionCalls.length, 1);
  assert.equal(second.stats.updated, 1);
  assert.equal(second.stats.deleted, 0);
  assert.equal(Object.keys(second.state.sources["10"]?.links ?? {}).length, 2);
});

test("hydrates a tagged split parent for an untagged changed child without scanning siblings", async () => {
  const source = new FakeApi(10);
  source.transactionsData = [
    tx(8, {
      tag_ids: [1],
      is_split_parent: true,
      children: [tx(9, { tag_ids: [], amount: "5.00" }), tx(10, { tag_ids: [], amount: "7.00" })],
    }),
  ];
  const family = new FakeApi(99);
  const first = await syncAll(family, [{ config: config(50), api: source }], initialState(), {
    now: new Date("2026-01-03T00:00:00Z"),
  });
  assert.equal(first.stats.created, 2);

  source.transactionsData = [
    tx(8, { tag_ids: [1], is_split_parent: true }),
    tx(9, {
      tag_ids: [],
      split_parent_id: 8,
      amount: "6.00",
      updated_at: "2026-01-03T00:00:00Z",
    }),
    tx(10, { tag_ids: [], split_parent_id: 8, amount: "7.00" }),
  ];
  const second = await syncAll(family, [{ config: config(50), api: source }], first.state, {
    now: new Date("2026-01-04T00:00:00Z"),
  });

  assert.deepEqual(source.transactionLookups, [8]);
  assert.equal(second.stats.updated, 1);
  assert.equal(second.stats.deleted, 0);
  assert.deepEqual(Object.keys(second.state.sources["10"]?.links ?? {}).sort(), [
    "lmbridge:10:10",
    "lmbridge:10:9",
  ]);
  assert.equal(
    family.transactionsData.find((item) => item.external_id === "lmbridge:10:10")?.amount,
    "7",
  );
});

test("hydrates a tagged group parent for an untagged changed child", async () => {
  const source = new FakeApi(10);
  source.transactionsData = [
    tx(18, {
      tag_ids: [1],
      is_group_parent: true,
      children: [
        tx(19, { tag_ids: [], group_parent_id: 18, amount: "5.00" }),
        tx(20, { tag_ids: [], group_parent_id: 18, amount: "7.00" }),
      ],
    }),
  ];
  const family = new FakeApi(99);
  const first = await syncAll(family, [{ config: config(50), api: source }], initialState(), {
    now: new Date("2026-01-03T00:00:00Z"),
  });
  assert.equal(first.stats.created, 2);

  source.transactionsData = [
    tx(18, { tag_ids: [1], is_group_parent: true }),
    tx(19, {
      tag_ids: [],
      group_parent_id: 18,
      amount: "6.00",
      updated_at: "2026-01-03T00:00:00Z",
    }),
    tx(20, { tag_ids: [], group_parent_id: 18, amount: "7.00" }),
  ];
  const second = await syncAll(family, [{ config: config(50), api: source }], first.state, {
    now: new Date("2026-01-04T00:00:00Z"),
  });

  assert.deepEqual(source.transactionLookups, [18]);
  assert.equal(second.stats.updated, 1);
  assert.equal(second.stats.deleted, 0);
  assert.equal(
    family.transactionsData.find((item) => item.external_id === "lmbridge:10:20")?.amount,
    "7",
  );
});

const category = (id: Id, name: string, extra: Partial<Category> = {}): Category => ({
  id,
  name,
  is_group: false,
  group_id: null,
  is_income: false,
  exclude_from_budget: false,
  exclude_from_totals: false,
  ...extra,
});

test("untagging a split parent removes inherited children while tagged children survive", async () => {
  const source = new FakeApi(10);
  const parent = (tag_ids: Id[], children: Transaction[], updated_at = "2026-01-02T00:00:00Z") =>
    tx(8, { tag_ids, is_split_parent: true, updated_at, children });
  source.transactionsData = [
    parent([1], [tx(9, { tag_ids: [], amount: "5.00" }), tx(10, { tag_ids: [], amount: "7.00" })]),
  ];
  const family = new FakeApi(99);
  const first = await syncAll(family, [{ config: config(50), api: source }], initialState(), {
    now: new Date("2026-01-03T00:00:00Z"),
  });
  assert.equal(first.stats.created, 2);
  source.transactionsData = [
    parent(
      [],
      [tx(9, { tag_ids: [1], amount: "5.00" }), tx(10, { tag_ids: [], amount: "7.00" })],
      "2026-01-03T00:00:00Z",
    ),
  ];
  const second = await syncAll(family, [{ config: config(50), api: source }], first.state, {
    now: new Date("2026-01-04T00:00:00Z"),
  });
  assert.equal(family.transactionCalls.length, 1);
  assert.equal(second.stats.deleted, 1);
  assert.deepEqual(Object.keys(second.state.sources["10"]?.links ?? {}), ["lmbridge:10:9"]);
  source.transactionsData = [
    parent(
      [],
      [tx(9, { tag_ids: [], amount: "5.00" }), tx(10, { tag_ids: [], amount: "7.00" })],
      "2026-01-04T00:00:00Z",
    ),
  ];
  const third = await syncAll(family, [{ config: config(50), api: source }], second.state, {
    now: new Date("2026-01-05T00:00:00Z"),
  });
  assert.equal(family.transactionCalls.length, 1);
  assert.equal(third.stats.deleted, 1);
  assert.deepEqual(third.state.sources["10"]?.links, {});
});

test("dry run plans virtual categories without mutating API, state, or checkpoints", async () => {
  const source = new FakeApi(10, [category(2, "Food")]);
  source.transactionsData = [tx(7, { category_id: 2 })];
  const family = new FakeApi(99);
  const before = structuredClone(initialState());
  const operations: unknown[] = [];
  let checkpoints = 0;
  const result = await syncAll(family, [{ config: config(50), api: source }], before, {
    dryRun: true,
    onOperation: (operation) => operations.push(operation),
    onCheckpoint: async () => {
      checkpoints += 1;
    },
  });
  assert.equal(result.stats.created, 1);
  assert.equal(result.stats.categories, 1);
  assert.equal(family.created.length, 0);
  assert.equal(family.categoryData.length, 0);
  assert.equal(checkpoints, 0);
  assert.deepEqual(result.state, before);
  assert.equal(operations.length, 2);
});

test("dry run shares virtual categories across sources", async () => {
  const one = new FakeApi(10, [category(2, "Food")]);
  one.transactionsData = [tx(7, { category_id: 2 })];
  const two = new FakeApi(20, [category(2, "Food")]);
  two.transactionsData = [tx(8, { category_id: 2 })];
  const family = new FakeApi(99);
  const operations: unknown[] = [];
  const result = await syncAll(
    family,
    [
      { config: config(50), api: one },
      { config: config(50), api: two },
    ],
    initialState(),
    { dryRun: true, onOperation: (operation) => operations.push(operation) },
  );
  assert.equal(result.stats.categories, 1);
  assert.equal(result.stats.created, 2);
  assert.equal(
    operations.filter((operation) => (operation as { kind: string }).kind === "create-category")
      .length,
    1,
  );
  assert.equal(family.categoryData.length, 0);
});

test("dry run virtual category IDs stay unique across three sources", async () => {
  const one = new FakeApi(10, [category(2, "Food")]);
  one.transactionsData = [tx(7, { category_id: 2 })];
  const two = new FakeApi(20, [category(2, "Travel")]);
  two.transactionsData = [tx(8, { category_id: 2 })];
  const three = new FakeApi(30, [category(2, "Food")]);
  three.transactionsData = [tx(9, { category_id: 2 })];
  const family = new FakeApi(99);
  const operations: unknown[] = [];
  const result = await syncAll(
    family,
    [
      { config: config(50), api: one },
      { config: config(50), api: two },
      { config: config(50), api: three },
    ],
    initialState(),
    { dryRun: true, onOperation: (operation) => operations.push(operation) },
  );
  assert.equal(result.stats.categories, 2);
  assert.equal(result.stats.created, 3);
  assert.equal(
    operations.filter((operation) => (operation as { kind: string }).kind === "create-category")
      .length,
    2,
  );
});

test("pending Shared transactions are excluded and include_pending is not requested", async () => {
  const source = new FakeApi(10);
  source.transactionsData = [
    tx(7, { is_pending: true }),
    tx(8, {
      is_split_parent: true,
      children: [
        tx(9, { is_pending: true, tag_ids: [1] }),
        tx(10, { amount: "2.00", tag_ids: [] }),
      ],
    }),
  ];
  const family = new FakeApi(99);
  const result = await syncAll(family, [{ config: config(50), api: source }], initialState());
  assert.equal(result.stats.created, 1);
  assert.equal(family.created[0]?.external_id, "lmbridge:10:10");
  assert.equal(source.transactionCalls[0]?.include_pending, undefined);
});

test("category conflict preflight occurs before any mutation", async () => {
  const source = new FakeApi(10, [category(2, "Food")]);
  source.transactionsData = [tx(7, { category_id: 2 })];
  const family = new FakeApi(99, [category(3, "Food", { is_group: true })]);
  await assert.rejects(
    syncAll(
      family,
      [{ config: { ...config(50), name: "groceries" }, api: source }],
      initialState(),
    ),
    /groceries.*Food.*expects a standalone category.*category group.*Rename or move/,
  );
  assert.equal(family.created.length, 0);
  assert.equal(family.categoryData.length, 1);
  assert.equal(family.createBatchSizes.length, 0);
});

test("creates transactions in batches of 100", async () => {
  const source = new FakeApi(10);
  source.transactionsData = Array.from({ length: 201 }, (_, index) => tx(index + 1));
  const family = new FakeApi(99);
  const result = await syncAll(family, [{ config: config(50), api: source }], initialState());
  assert.deepEqual(family.createBatchSizes, [100, 100, 1]);
  assert.equal(result.stats.created, 201);
});

test("adopts duplicate create outcomes and records the link", async () => {
  const source = new FakeApi(10);
  source.transactionsData = [tx(7)];
  const family = new FakeApi(99);
  const existing = tx(700, { external_id: "lmbridge:10:7", manual_account_id: 50 });
  family.transactionsData = [existing];
  family.adoptExternalIds.add("lmbridge:10:7");
  const state = {
    version: 1 as const,
    sources: {
      "10": {
        cursor: "2026-01-01T00:00:00Z",
        links: {},
        binding: defaultBinding,
      },
    },
  };
  const result = await syncAll(family, [{ config: config(50), api: source }], state);
  assert.equal(result.stats.adopted, 1);
  assert.equal(result.stats.created, 0);
  assert.equal(result.state.sources["10"]?.links["lmbridge:10:7"]?.familyId, 700);
});

test("reconciles a stale adopted copy and clears its notes when sharing is off", async () => {
  const source = new FakeApi(10);
  source.transactionsData = [
    tx(7, { amount: "13.00", payee: "New Shop", notes: "current private note" }),
  ];
  const family = new FakeApi(99);
  family.transactionsData = [
    tx(700, {
      external_id: "lmbridge:10:7",
      manual_account_id: 50,
      amount: "12.00",
      payee: "Old Shop",
      notes: "old note",
    }),
  ];
  family.adoptExternalIds.add("lmbridge:10:7");
  const state = {
    version: 1 as const,
    sources: {
      "10": {
        cursor: "2026-01-01T00:00:00Z",
        links: {},
        binding: { ...defaultBinding, shareNotes: false },
      },
    },
  };

  const operations: SyncOperation[] = [];
  const result = await syncAll(family, [{ config: config(50), api: source }], state, {
    shareNotes: false,
    onOperation: (operation) => operations.push(operation),
  });

  assert.deepEqual(family.transactionLookups, [700]);
  assert.deepEqual(family.updateBatchSizes, [1]);
  assert.equal(family.updated.length, 1);
  assert.equal(family.updated[0]?.write.amount, "13");
  assert.equal(family.updated[0]?.write.notes, "");
  assert.equal(family.transactionsData[0]?.payee, "New Shop");
  assert.equal(result.stats.adopted, 1);
  assert.equal(result.stats.updated, 0);
  assert.equal(result.state.sources["10"]?.links["lmbridge:10:7"]?.familyId, 700);
  assert.deepEqual(operations, [
    {
      kind: "adopt",
      source: "private",
      externalId: "lmbridge:10:7",
      familyId: 700,
      date: "2026-01-02",
      payee: "New Shop",
      amount: "13",
      notesCleared: true,
    },
  ]);
});

test("never links or modifies an adopted transaction outside the configured account", async () => {
  const source = new FakeApi(10);
  source.transactionsData = [tx(7)];
  const family = new FakeApi(99);
  const foreign = tx(700, {
    external_id: "lmbridge:10:7",
    manual_account_id: 999,
    amount: "99.00",
  });
  family.transactionsData = [foreign];
  family.adoptExternalIds.add("lmbridge:10:7");
  const state = {
    version: 1 as const,
    sources: {
      "10": {
        cursor: "2026-01-01T00:00:00Z",
        links: {},
        binding: defaultBinding,
      },
    },
  };
  const checkpoints: SyncState[] = [];

  await assert.rejects(
    syncAll(family, [{ config: config(50), api: source }], state, {
      onCheckpoint: async (snapshot) => {
        checkpoints.push(snapshot);
      },
    }),
    /cannot adopt.*not owned/i,
  );

  assert.deepEqual(family.transactionLookups, [700]);
  assert.equal(family.updated.length, 0);
  assert.equal(foreign.amount, "99.00");
  assert.deepEqual(state.sources["10"]?.links, {});
  assert.equal(checkpoints.length, 1);
  assert.deepEqual(checkpoints[0]?.sources["10"], {
    binding: state.sources["10"].binding,
    links: {},
  });
});

test("failed adopted reconciliation leaves the cursor and link retryable", async () => {
  const source = new FakeApi(10);
  source.transactionsData = [tx(7, { amount: "13.00", updated_at: "2026-01-02T00:00:00Z" })];
  const family = new FakeApi(99);
  family.transactionsData = [
    tx(700, { external_id: "lmbridge:10:7", manual_account_id: 50, amount: "12.00" }),
  ];
  family.adoptExternalIds.add("lmbridge:10:7");
  family.failUpdateBatch = 1;
  const state = {
    version: 1 as const,
    sources: {
      "10": {
        cursor: "2026-01-01T00:00:00Z",
        links: {},
        binding: defaultBinding,
      },
    },
  };
  const checkpoints: SyncState[] = [];

  await assert.rejects(
    syncAll(family, [{ config: config(50), api: source }], state, {
      onCheckpoint: async (snapshot) => {
        checkpoints.push(snapshot);
      },
    }),
    /injected update/i,
  );
  assert.deepEqual(state.sources["10"], {
    cursor: "2026-01-01T00:00:00Z",
    links: {},
    binding: defaultBinding,
  });
  assert.equal(checkpoints.length, 1);
  assert.deepEqual(checkpoints[0]?.sources["10"], {
    binding: state.sources["10"].binding,
    links: {},
  });

  delete family.failUpdateBatch;
  const retry = await syncAll(
    family,
    [{ config: config(50), api: source }],
    checkpoints[0] as SyncState,
  );
  assert.equal(source.transactionCalls.at(-1)?.tag_id, 1);
  assert.equal(retry.stats.updated, 1);
  assert.equal(retry.state.sources["10"]?.links["lmbridge:10:7"]?.familyId, 700);
});

test("retry removes a newly untagged copy when saving its new link failed", async () => {
  const source = new FakeApi(10);
  source.transactionsData = [tx(7)];
  const family = new FakeApi(99);
  const binding = defaultBinding;
  const cursor = "2026-01-01T00:00:00Z";
  const state: SyncState = { version: 1, sources: { "10": { binding, cursor, links: {} } } };
  let persisted = state;

  await assert.rejects(
    syncAll(family, [{ config: config(50), api: source }], state, {
      onCheckpoint: async (snapshot) => {
        if (family.created.length > 0) throw new Error("injected post-create save failure");
        persisted = snapshot;
      },
    }),
    /injected post-create save failure/,
  );
  assert.equal(source.transactionCalls[0]?.updated_since, cursor);
  assert.equal(family.created.length, 1);
  assert.deepEqual(persisted.sources["10"], { binding, links: {} });

  source.transactionsData = [tx(7, { tag_ids: [], updated_at: "2026-01-03T00:00:00Z" })];
  const retry = await syncAll(family, [{ config: config(50), api: source }], persisted);

  assert.equal(source.transactionCalls.at(-1)?.tag_id, 1);
  assert.equal(family.transactionCalls.at(-1)?.manual_account_id, 50);
  assert.deepEqual(family.deleted, [family.transactionsData[0]?.id]);
  assert.equal(retry.stats.created, 0);
  assert.equal(retry.stats.deleted, 1);
  assert.deepEqual(retry.state.sources["10"]?.links, {});
  assert.ok(retry.state.sources["10"]?.cursor);
});

test("a failed pre-create save prevents Family transaction writes", async () => {
  const source = new FakeApi(10);
  source.transactionsData = [tx(7)];
  const family = new FakeApi(99);

  await assert.rejects(
    syncAll(family, [{ config: config(50), api: source }], initialState(), {
      onCheckpoint: async (snapshot) => {
        assert.deepEqual(snapshot.sources["10"], {
          binding: legacyBinding,
          links: {},
        });
        throw new Error("injected pre-create save failure");
      },
    }),
    /injected pre-create save failure/,
  );

  assert.deepEqual(family.createBatchSizes, []);
  assert.deepEqual(family.updateBatchSizes, []);
  assert.deepEqual(family.deleteBatchSizes, []);
});

test("source checkpoint survives a later source failure", async () => {
  const one = new FakeApi(10);
  one.transactionsData = [tx(7)];
  const two = new FakeApi(20, [], []);
  const family = new FakeApi(99);
  const checkpoints: SyncState[] = [];
  await assert.rejects(
    syncAll(
      family,
      [
        { config: config(50), api: one },
        { config: { ...config(60), name: "second" }, api: two },
      ],
      initialState(),
      {
        onCheckpoint: async (snapshot) => {
          checkpoints.push(snapshot);
        },
      },
    ),
    /second/,
  );
  assert.ok(checkpoints.some((snapshot) => snapshot.sources["10"]?.cursor));
  assert.equal(
    checkpoints.some((snapshot) => snapshot.sources["20"]?.cursor),
    false,
  );
});

test("failed mutation batches do not checkpoint unapplied links", async () => {
  const source = new FakeApi(10);
  source.transactionsData = Array.from({ length: 101 }, (_, index) => tx(index + 1));
  const family = new FakeApi(99);
  family.failCreateBatch = 2;
  const checkpoints: SyncState[] = [];
  await assert.rejects(
    syncAll(family, [{ config: config(50), api: source }], initialState(), {
      onCheckpoint: async (snapshot) => {
        checkpoints.push(snapshot);
      },
    }),
    /injected create/,
  );
  assert.equal(checkpoints.length, 2);
  assert.deepEqual(checkpoints[0]?.sources["10"]?.links, {});
  assert.equal(Object.keys(checkpoints[1]?.sources["10"]?.links ?? {}).length, 100);
  assert.equal(checkpoints[1]?.sources["10"]?.links["lmbridge:10:101"], undefined);
});

test("failed delete batches retain links for unapplied work", async () => {
  const source = new FakeApi(10);
  source.transactionsData = Array.from({ length: 201 }, (_, index) => tx(index + 1));
  const family = new FakeApi(99);
  const first = await syncAll(family, [{ config: config(50), api: source }], initialState(), {
    now: new Date("2026-01-03T00:00:00Z"),
  });
  source.transactionsData = [];
  family.failDeleteBatch = 2;
  const checkpoints: SyncState[] = [];
  await assert.rejects(
    syncAll(family, [{ config: config(50), api: source }], first.state, {
      full: true,
      onCheckpoint: async (snapshot) => {
        checkpoints.push(snapshot);
      },
    }),
    /injected delete/,
  );
  assert.deepEqual(family.deleteBatchSizes, [100, 100]);
  assert.equal(Object.keys(checkpoints.at(-1)?.sources["10"]?.links ?? {}).length, 101);
});

test("full recovery clears a local link whose Family target is already absent", async () => {
  const source = new FakeApi(10);
  source.transactionsData = [tx(7)];
  const family = new FakeApi(99);
  const first = await syncAll(family, [{ config: config(50), api: source }], initialState());
  family.transactionsData = [];
  source.transactionsData = [];
  const result = await syncAll(family, [{ config: config(50), api: source }], first.state, {
    full: true,
  });
  assert.deepEqual(result.state.sources["10"]?.links, {});
  assert.deepEqual(family.deleteBatchSizes, []);
});

test("normalizes amount, currency, and note clearing without churn", async () => {
  const source = new FakeApi(10);
  source.transactionsData = [tx(7, { amount: ".50", currency: "cad", notes: "note" })];
  const family = new FakeApi(99);
  const first = await syncAll(family, [{ config: config(50), api: source }], initialState(), {
    now: new Date("2026-01-03T00:00:00Z"),
  });
  assert.equal(family.created[0]?.amount, "0.5");
  source.transactionsData = [
    tx(7, {
      amount: "0.50",
      currency: "CAD" as unknown as Transaction["currency"],
      notes: null,
      updated_at: "2026-01-03T00:00:00Z",
    }),
  ];
  const second = await syncAll(family, [{ config: config(50), api: source }], first.state);
  assert.equal(second.stats.updated, 1);
  assert.equal(family.updated[0]?.write.notes, "");
  assert.equal(family.updated[0]?.write.currency, "cad");
  const third = await syncAll(family, [{ config: config(50), api: source }], second.state, {
    full: true,
  });
  assert.equal(third.stats.updated, 0);
  assert.equal(third.stats.unchanged, 1);
});

test("disabling note sharing previews and clears old notes and omits new notes", async () => {
  const source = new FakeApi(10);
  source.transactionsData = [tx(7), tx(8, { notes: null })];
  const family = new FakeApi(99);
  const sources = [{ config: config(50), api: source }];
  const first = await syncAll(family, sources, initialState(), {
    now: new Date("2026-01-03T00:00:00Z"),
  });
  assert.equal(family.created[0]?.notes, "note");
  const familyId = first.state.sources["10"]?.links["lmbridge:10:7"]?.familyId;
  source.transactionsData.push(tx(9, { notes: "new private note" }));
  const preview: SyncOperation[] = [];
  const result = await syncAll(family, sources, first.state, {
    shareNotes: false,
    dryRun: true,
    onOperation: (operation) => preview.push(operation),
  });

  assert.deepEqual(result.state, first.state);
  assert.equal(family.updated.length, 0);
  assert.equal(family.created.length, 2);
  const clearing = {
    kind: "update",
    source: "private",
    externalId: "lmbridge:10:7",
    familyId,
    date: "2026-01-02",
    payee: "Shop",
    amount: "12",
    notesCleared: true,
  };
  assert.deepEqual(
    preview.filter((operation) => operation.kind === "update"),
    [clearing],
  );

  const operations: SyncOperation[] = [];
  const second = await syncAll(family, sources, first.state, {
    shareNotes: false,
    now: new Date("2026-01-04T00:00:00Z"),
    onOperation: (operation) => operations.push(operation),
  });
  assert.equal(source.transactionCalls.at(-1)?.tag_id, 1);
  assert.equal(family.updated[0]?.write.notes, "");
  assert.equal(family.created[2]?.notes, "");
  assert.deepEqual(
    operations.filter((operation) => operation.kind === "update"),
    [clearing],
  );
  assert.deepEqual(second.state.sources["10"]?.binding, { ...defaultBinding, shareNotes: false });

  const unchanged = await syncAll(family, sources, second.state, { shareNotes: false });
  assert.equal(source.transactionCalls.at(-1)?.updated_since, "2026-01-03T23:59:59.000Z");
  assert.equal(unchanged.stats.updated, 0);

  const restored = await syncAll(family, sources, unchanged.state, { shareNotes: true });
  assert.equal(source.transactionCalls.at(-1)?.tag_id, 1);
  assert.equal(restored.stats.updated, 2);
  assert.deepEqual(
    family.transactionsData.map((item) => item.notes),
    ["note", "", "new private note"],
  );
  assert.deepEqual(restored.state.sources["10"]?.binding, defaultBinding);
});

test("a failed update-only note migration invalidates the cursor before a remote write", async () => {
  const source = new FakeApi(10);
  source.transactionsData = [tx(7)];
  const family = new FakeApi(99);
  const sources = [{ config: config(50), api: source }];
  const first = await syncAll(family, sources, initialState(), {
    now: new Date("2026-01-03T00:00:00Z"),
  });
  const update = family.updateTransactions.bind(family);
  family.updateTransactions = async (updates) => {
    await update(updates);
    throw new Error("injected error after remote update");
  };
  let persisted = first.state;
  await assert.rejects(
    syncAll(family, sources, first.state, {
      shareNotes: false,
      onCheckpoint: async (snapshot) => {
        persisted = snapshot;
      },
    }),
    /injected error after remote update/,
  );
  assert.equal(family.transactionsData[0]?.notes, "");
  assert.equal(persisted.sources["10"]?.cursor, undefined);
  assert.deepEqual(persisted.sources["10"]?.binding, defaultBinding);

  family.updateTransactions = update;
  const retry = await syncAll(family, sources, persisted);
  assert.equal(source.transactionCalls.at(-1)?.tag_id, 1);
  assert.equal(retry.stats.updated, 1);
  assert.equal(family.transactionsData[0]?.notes, "note");
});
