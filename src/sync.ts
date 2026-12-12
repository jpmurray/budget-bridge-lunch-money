import type {
  Category,
  CategoryWrite,
  Id,
  LunchMoneyApi,
  SourceConfig,
  SyncLink,
  SyncOperation,
  SyncOptions,
  SyncState,
  SyncStats,
  Transaction,
  TransactionFilters,
  TransactionWrite,
} from "./types.js";

type Source = { config: SourceConfig; api: LunchMoneyApi };
type Root = { id: Id; items: Transaction[]; observed: Set<Id>; complete: boolean };
type CategoryInfo = { category: Category; group?: Category };
const INCLUDE_FLAGS = {
  include_split_parents: true,
  include_group_children: true,
  include_children: true,
} as const;
const CURSOR_OVERLAP_MS = 1_000;
const EXTERNAL_ID_NAMESPACE = "lmbridge";
const emptyStats = (): SyncStats => ({
  created: 0,
  adopted: 0,
  updated: 0,
  deleted: 0,
  unchanged: 0,
  categories: 0,
});

function externalIdPrefix(accountId: Id): string {
  return `${EXTERNAL_ID_NAMESPACE}:${accountId}:`;
}
function externalId(accountId: Id, itemId: Id): string {
  return `${externalIdPrefix(accountId)}${itemId}`;
}
function amountKey(value: string | number): string {
  const text = String(value).trim();
  const match = text.match(/^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))$/);
  if (!match) return text;
  const sign = match[1] === "-" ? "-" : "";
  const whole = (match[2] ?? "0").replace(/^0+(?=\d)/, "") || "0";
  const fraction = (match[3] ?? match[4] ?? "").replace(/0+$/, "");
  if (whole === "0" && fraction === "") return "0";
  return `${sign}${whole}${fraction ? `.${fraction}` : ""}`;
}
function tagged(transaction: Transaction, tagId: Id): boolean {
  return transaction.tag_ids?.includes(tagId) ?? false;
}
function rootIdOf(transaction: Transaction): Id {
  return transaction.split_parent_id ?? transaction.group_parent_id ?? transaction.id;
}
function uniqueTransactions(items: Transaction[]): Transaction[] {
  const seen = new Set<Id>();
  const unique: Transaction[] = [];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    unique.push(item);
  }
  return unique;
}

/* Embedded children are normalized to a parent relationship when the API omits it. */
function rootsOf(transactions: Transaction[], tagId: Id): Root[] {
  const grouped = new Map<Id, Transaction[]>();
  const add = (item: Transaction, rootId?: Id, parent?: Transaction) => {
    if (item.is_pending) return;
    const root = rootId ?? rootIdOf(item);
    const normalized =
      rootId === undefined
        ? item
        : {
            ...item,
            ...(parent?.is_split_parent ? { split_parent_id: item.split_parent_id ?? root } : {}),
            ...(parent?.is_group_parent ? { group_parent_id: item.group_parent_id ?? root } : {}),
          };
    const list = grouped.get(root) ?? [];
    list.push(normalized);
    grouped.set(root, list);
    if (item.children !== undefined) for (const child of item.children) add(child, item.id, item);
  };
  for (const item of transactions) add(item);
  const roots: Root[] = [];
  for (const [id, candidates] of grouped) {
    const all = uniqueTransactions(candidates);
    const parent = all.find((item) => item.id === id);
    const hasChildren = parent?.children !== undefined;
    const structuralParent =
      parent && (hasChildren || parent.is_split_parent || parent.is_group_parent);
    if (structuralParent) {
      const children = (
        hasChildren ? (parent.children ?? []) : all.filter((item) => item.id !== parent.id)
      ).filter((item) => !item.is_pending);
      roots.push({
        id,
        items: uniqueTransactions(
          tagged(parent, tagId) ? children : children.filter((item) => tagged(item, tagId)),
        ),
        observed: new Set(all.map((item) => item.id)),
        // A parent without an embedded children array does not prove that all
        // siblings were returned.
        complete: hasChildren,
      });
    } else {
      roots.push({
        id,
        items: uniqueTransactions(all.filter((item) => tagged(item, tagId))),
        observed: new Set(all.map((item) => item.id)),
        complete: parent !== undefined,
      });
    }
  }
  return roots;
}

function categoryIndex(categories: Category[]): Map<Id, CategoryInfo> {
  const result = new Map<Id, CategoryInfo>();
  const visit = (category: Category, group?: Category) => {
    result.set(category.id, { category, ...(group ? { group } : {}) });
    for (const child of category.children ?? []) visit(child, category.is_group ? category : group);
  };
  for (const category of categories) visit(category);
  for (const info of result.values())
    if (!info.category.is_group && !info.group && info.category.group_id != null) {
      const group = result.get(info.category.group_id)?.category;
      if (group?.is_group) result.set(info.category.id, { category: info.category, group });
    }
  return result;
}
function categoryPath(info: CategoryInfo): string {
  return info.group ? `${info.group.name} > ${info.category.name}` : info.category.name;
}
function categoryLocation(info: CategoryInfo): string {
  if (info.category.is_group) return "a category group";
  if (info.group) return `a category under group '${info.group.name}'`;
  return "a standalone category";
}
function groupedCategoryKey(groupName: string, categoryName: string): string {
  return JSON.stringify([groupName, categoryName]);
}
function categoryFlags(category: Category): CategoryWrite {
  const result: CategoryWrite = { name: category.name, is_group: category.is_group };
  for (const field of ["is_income", "exclude_from_budget", "exclude_from_totals"] as const)
    if (category[field] !== undefined) result[field] = category[field];
  return result;
}

type CategoryPlan = { sourceId: Id; path: string; categoryId: Id };
type CategoryCreate = { path: string; input: CategoryWrite; virtualId: Id };
function preflightCategories(
  source: string,
  sourceCategories: Category[],
  familyCategories: Category[],
  usedIds: Set<Id>,
): { plans: CategoryPlan[]; creates: CategoryCreate[] } {
  const sourceIndex = categoryIndex(sourceCategories);
  const familyIndex = categoryIndex(familyCategories);
  const familyEntries = [...familyIndex.values()];
  const plans: CategoryPlan[] = [];
  const creates: CategoryCreate[] = [];
  const virtualByPath = new Map<string, Id>();
  let virtualId = -1;
  const fail = (path: string, expected: string, conflicts: CategoryInfo[]): never => {
    const locations = [...new Set(conflicts.map(categoryLocation))].join(" and ");
    throw new Error(
      `Source '${source}' category '${path}' expects ${expected}, but Family has the same name as ${locations}. Rename or move the Family category, then retry.`,
    );
  };
  const sameName = (name: string) => familyEntries.filter((info) => info.category.name === name);
  const exactGroup = (name: string) =>
    familyEntries.filter((info) => info.category.is_group && info.category.name === name);
  const exactStandalone = (name: string) =>
    familyEntries.find(
      (info) =>
        !info.category.is_group &&
        !info.group &&
        info.category.group_id == null &&
        info.category.name === name,
    );
  const groupTarget = (group: Category, path: string): Id => {
    const matches = exactGroup(group.name);
    const named = sameName(group.name);
    if (named.some((info) => !info.category.is_group) || matches.length > 1)
      fail(path, `a category group named '${group.name}'`, named);
    if (matches[0]) return matches[0].category.id;
    const existing = virtualByPath.get(group.name);
    if (existing !== undefined) return existing;
    const id = virtualId--;
    virtualByPath.set(group.name, id);
    creates.push({ path: group.name, input: categoryFlags(group), virtualId: id });
    return id;
  };
  for (const sourceId of usedIds) {
    const info = sourceIndex.get(sourceId);
    if (!info)
      throw new Error(`Source '${source}' category '${sourceId}' was not returned by Lunch Money`);
    const path = categoryPath(info);
    if (info.category.is_group) {
      plans.push({ sourceId, path, categoryId: groupTarget(info.category, path) });
      continue;
    }
    if (info.group) {
      const targetGroup = groupTarget(info.group, path);
      const matching = familyEntries.filter(
        (candidate) =>
          !candidate.category.is_group &&
          candidate.category.name === info.category.name &&
          candidate.group?.id === targetGroup,
      );
      if (
        sameName(info.category.name).some(
          (candidate) => candidate.category.is_group || candidate.group?.id !== targetGroup,
        )
      )
        fail(path, `a category under group '${info.group.name}'`, sameName(info.category.name));
      let target = matching[0]?.category.id;
      if (target === undefined) {
        const key = groupedCategoryKey(info.group.name, info.category.name);
        const existingVirtual = virtualByPath.get(key);
        if (existingVirtual !== undefined) target = existingVirtual;
        else {
          target = virtualId--;
          virtualByPath.set(key, target);
          creates.push({
            path,
            input: { ...categoryFlags(info.category), is_group: false, group_id: targetGroup },
            virtualId: target,
          });
        }
      }
      plans.push({ sourceId, path, categoryId: target });
    } else {
      const same = sameName(info.category.name);
      const target = exactStandalone(info.category.name);
      if (
        same.some(
          (candidate) =>
            candidate.category.is_group || candidate.group || candidate.category.group_id != null,
        ) ||
        same.length > 1
      )
        fail(path, "a standalone category", same);
      if (target) plans.push({ sourceId, path, categoryId: target.category.id });
      else {
        const existing = virtualByPath.get(info.category.name);
        const id = existing ?? virtualId--;
        if (existing === undefined) {
          virtualByPath.set(info.category.name, id);
          creates.push({
            path,
            input: { ...categoryFlags(info.category), is_group: false },
            virtualId: id,
          });
        }
        plans.push({ sourceId, path, categoryId: id });
      }
    }
  }
  return { plans, creates };
}

function writeFor(
  transaction: Transaction,
  accountId: Id,
  familyAccountId: Id,
  categoryId: Id | null,
  shareNotes: boolean,
): TransactionWrite {
  const write: TransactionWrite = {
    date: transaction.date,
    amount: amountKey(transaction.amount),
    currency: String(transaction.currency).toLowerCase() as TransactionWrite["currency"],
    payee: transaction.payee,
    notes: shareNotes ? (transaction.notes ?? "") : "",
    category_id: categoryId,
    manual_account_id: familyAccountId,
    external_id: externalId(accountId, transaction.id),
  };
  if (transaction.status === "reviewed" || transaction.status === "unreviewed")
    write.status = transaction.status;
  return write;
}
function clearsNotes(transaction: Transaction, shareNotes: boolean): boolean {
  return !shareNotes && (transaction.notes ?? "") !== "";
}
function sameWrite(transaction: Transaction, write: TransactionWrite): boolean {
  return (
    transaction.date === write.date &&
    amountKey(transaction.amount) === amountKey(write.amount) &&
    String(transaction.currency).toLowerCase() === String(write.currency).toLowerCase() &&
    transaction.payee === write.payee &&
    (transaction.notes ?? "") === (write.notes ?? "") &&
    (transaction.category_id ?? null) === (write.category_id ?? null) &&
    transaction.manual_account_id === write.manual_account_id &&
    transaction.external_id === write.external_id &&
    (write.status === undefined || transaction.status === write.status)
  );
}
function isOwnedFamilyTransaction(
  transaction: Transaction | undefined,
  familyAccountId: Id | null,
  expectedExternalId: string,
): transaction is Transaction {
  return (
    transaction?.manual_account_id === familyAccountId &&
    transaction.external_id === expectedExternalId
  );
}
function cloneState(state: SyncState): SyncState {
  const sources: SyncState["sources"] = {};
  for (const [key, value] of Object.entries(state.sources))
    sources[key] = {
      ...(value.cursor !== undefined ? { cursor: value.cursor } : {}),
      links: { ...value.links },
      ...(value.binding !== undefined ? { binding: { ...value.binding } } : {}),
    };
  return { version: 1, sources };
}
function chunk<T>(items: T[], size = 100): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size)
    result.push(items.slice(index, index + size));
  return result;
}
type CreatePlan = { externalId: string; rootId: Id; write: TransactionWrite };
type UpdatePlan = CreatePlan & { familyId: Id; notesCleared?: true };
type DeletePlan = { externalId: string; familyId: Id };
type DesiredTransactions = Map<string, { transaction: Transaction; rootId: Id }>;
type TransactionPlan = {
  creates: CreatePlan[];
  updates: UpdatePlan[];
  deletes: DeletePlan[];
  workingLinks: Record<string, SyncLink>;
};

function planTransactions(
  accountId: Id,
  familyAccountId: Id,
  roots: Root[],
  desired: DesiredTransactions,
  categoryBySourceId: Map<Id, Id>,
  links: Record<string, SyncLink>,
  familyByExternal: Map<string, Transaction>,
  familyById: Map<Id, Transaction>,
  full: boolean,
  shareNotes: boolean,
  stats: SyncStats,
): TransactionPlan {
  // Keep unconfirmed changes separate so a failed batch never reaches a checkpoint.
  const workingLinks: Record<string, SyncLink> = { ...links };
  const creates: CreatePlan[] = [];
  const updates: UpdatePlan[] = [];
  const deletes: DeletePlan[] = [];
  const deletedFamilyIds = new Set<Id>();
  const prefix = externalIdPrefix(accountId);
  const rootInfo = new Map(roots.map((root) => [root.id, root]));
  const rootsToProcess = new Set(roots.map((root) => root.id));
  const observedIds = new Set<Id>();
  for (const root of roots) for (const id of root.observed) observedIds.add(id);
  const desiredByRoot = new Map<Id, Array<[string, { transaction: Transaction; rootId: Id }]>>();
  for (const entry of desired) {
    const list = desiredByRoot.get(entry[1].rootId) ?? [];
    list.push(entry);
    desiredByRoot.set(entry[1].rootId, list);
  }
  const linksByRoot = new Map<Id, Array<[string, SyncLink]>>();
  for (const entry of Object.entries(workingLinks)) {
    const list = linksByRoot.get(entry[1].rootId) ?? [];
    list.push(entry);
    linksByRoot.set(entry[1].rootId, list);
  }

  // An observed transaction may have moved out of its saved group. Process
  // that former root too so an inherited share can be removed incrementally.
  for (const itemId of observedIds) {
    const link = workingLinks[externalId(accountId, itemId)];
    if (link) rootsToProcess.add(link.rootId);
  }
  if (full) for (const link of Object.values(links)) rootsToProcess.add(link.rootId);
  for (const rootId of rootsToProcess) {
    const desiredForRoot = desiredByRoot.get(rootId) ?? [];
    for (const [id, link] of linksByRoot.get(rootId) ?? []) {
      // A transaction may have moved to another root since the link was saved.
      // Deletion is global, not per-root: a desired transaction must never be
      // deleted just because its root changed.
      if (link.rootId !== rootId || desired.has(id)) continue;
      const itemId = Number(id.slice(prefix.length));
      const root = rootInfo.get(rootId);
      if (!full && !(root?.complete || root?.observed.has(itemId) || observedIds.has(itemId)))
        continue;
      if (!isOwnedFamilyTransaction(familyById.get(link.familyId), familyAccountId, id)) {
        // A saved link is not authority to mutate a destination transaction.
        // Forget an unowned/missing link; a desired item is recreated below,
        // while an undesired item remains untouched.
        delete workingLinks[id];
        continue;
      }
      if (deletedFamilyIds.has(link.familyId)) {
        delete workingLinks[id];
        continue;
      }
      // A full scan is restart recovery too: clear stale state without deleting twice.
      if (full && !familyById.has(link.familyId)) {
        delete workingLinks[id];
        delete links[id];
        continue;
      }
      deletes.push({ externalId: id, familyId: link.familyId });
      deletedFamilyIds.add(link.familyId);
      delete workingLinks[id];
    }

    for (const [id, item] of desiredForRoot) {
      const categoryId =
        item.transaction.category_id == null
          ? null
          : (categoryBySourceId.get(item.transaction.category_id) ?? null);
      const write = writeFor(item.transaction, accountId, familyAccountId, categoryId, shareNotes);
      const linked = workingLinks[id];
      const linkedFamily = linked && familyById.get(linked.familyId);
      // Only an exact external ID in the configured account authorizes an
      // update. Never fall back to a saved family ID here.
      const existing = familyByExternal.get(id);
      if (existing) {
        workingLinks[id] = { familyId: existing.id, rootId };
        if (sameWrite(existing, write)) {
          links[id] = { familyId: existing.id, rootId };
          stats.unchanged += 1;
        } else {
          updates.push({
            externalId: id,
            rootId,
            familyId: existing.id,
            write,
            ...(clearsNotes(existing, shareNotes) ? { notesCleared: true } : {}),
          });
        }
      } else if (!full && isOwnedFamilyTransaction(linkedFamily, familyAccountId, id)) {
        updates.push({
          externalId: id,
          rootId,
          familyId: linkedFamily.id,
          write,
          ...(clearsNotes(linkedFamily, shareNotes) ? { notesCleared: true } : {}),
        });
        workingLinks[id] = { familyId: linkedFamily.id, rootId };
      } else {
        creates.push({ externalId: id, rootId, write });
      }
    }
  }

  if (full) {
    const desiredKeys = new Set(desired.keys());
    for (const [id, transaction] of familyByExternal) {
      if (desiredKeys.has(id) || deletedFamilyIds.has(transaction.id)) continue;
      deletes.push({ externalId: id, familyId: transaction.id });
      deletedFamilyIds.add(transaction.id);
    }
    for (const [id, link] of Object.entries(workingLinks)) {
      if (desiredKeys.has(id)) continue;
      if (!isOwnedFamilyTransaction(familyById.get(link.familyId), familyAccountId, id)) {
        delete links[id];
        delete workingLinks[id];
        continue;
      }
      if (
        !deletedFamilyIds.has(link.familyId) &&
        !familyByExternal.has(id) &&
        familyById.has(link.familyId)
      ) {
        deletes.push({ externalId: id, familyId: link.familyId });
        deletedFamilyIds.add(link.familyId);
      }
      if (!familyById.has(link.familyId)) delete links[id];
      delete workingLinks[id];
    }
  }

  return { creates, updates, deletes, workingLinks };
}

async function executeTransactionPlan(
  family: LunchMoneyApi,
  sourceName: string,
  plan: TransactionPlan,
  links: Record<string, SyncLink>,
  stats: SyncStats,
  shareNotes: boolean,
  report: (operation: SyncOperation) => void,
  checkpoint: () => Promise<void>,
): Promise<void> {
  for (const batch of chunk(plan.creates)) {
    const outcomes = await family.createTransactions(batch.map((item) => item.write));
    const byExternal = new Map(outcomes.map((outcome) => [outcome.externalId, outcome]));
    const adopted = batch.flatMap((item) => {
      const outcome = byExternal.get(item.externalId);
      return outcome && !outcome.created ? [{ item, outcome }] : [];
    });
    for (const item of batch) {
      const outcome = byExternal.get(item.externalId);
      if (!outcome)
        throw new Error(
          `Source '${sourceName}' did not return a create outcome for ${item.externalId}`,
        );
    }

    // A duplicate create outcome is only an adoption claim. Verify that the
    // returned transaction is still ours before reconciling or persisting it.
    // Fetch only adopted IDs; newly-created transactions are already known to
    // have the requested fields.
    const adoptedTransactions = await Promise.all(
      adopted.map(async ({ item, outcome }) => ({
        item,
        outcome,
        transaction: await family.transaction(outcome.familyId),
      })),
    );
    const verifiedAdoptions: Array<{
      item: (typeof adopted)[number]["item"];
      outcome: (typeof adopted)[number]["outcome"];
      transaction: Transaction;
    }> = [];
    for (const { item, outcome, transaction } of adoptedTransactions) {
      if (!isOwnedFamilyTransaction(transaction, item.write.manual_account_id, item.externalId))
        throw new Error(
          `Source '${sourceName}' cannot adopt ${item.externalId}: Family transaction ${outcome.familyId} is missing or is not owned by the configured manual account`,
        );
      // The ownership check above also establishes that the lookup succeeded.
      if (!transaction) throw new Error(`Family transaction ${outcome.familyId} is missing`);
      verifiedAdoptions.push({ item, outcome, transaction });
    }

    // An adopted transaction may predate the current source copy. Reconcile
    // it in one batch, but do not count/report a second "updated" operation:
    // adoption remains the primary operation for this create request.
    const staleAdoptions = verifiedAdoptions.filter(
      ({ transaction, item }) => !sameWrite(transaction, item.write),
    );
    const adoptionsClearingNotes = new Set(
      staleAdoptions
        .filter(({ transaction }) => clearsNotes(transaction, shareNotes))
        .map(({ item }) => item.externalId),
    );
    if (staleAdoptions.length > 0)
      await family.updateTransactions(
        staleAdoptions.map(({ item, outcome }) => ({ id: outcome.familyId, write: item.write })),
      );

    for (const item of batch) {
      const outcome = byExternal.get(item.externalId);
      if (!outcome) continue;
      const newLink: SyncLink = { familyId: outcome.familyId, rootId: item.rootId };
      links[item.externalId] = newLink;
      plan.workingLinks[item.externalId] = newLink;
      stats[outcome.created ? "created" : "adopted"] += 1;
      report({
        kind: outcome.created ? "create" : "adopt",
        source: sourceName,
        externalId: item.externalId,
        familyId: outcome.familyId,
        date: item.write.date,
        payee: item.write.payee,
        amount: item.write.amount,
        ...(adoptionsClearingNotes.has(item.externalId) ? { notesCleared: true } : {}),
      });
    }
    await checkpoint();
  }

  for (const batch of chunk(plan.updates)) {
    await family.updateTransactions(
      batch.map((item) => ({ id: item.familyId, write: item.write })),
    );
    for (const item of batch) {
      const newLink: SyncLink = { familyId: item.familyId, rootId: item.rootId };
      links[item.externalId] = newLink;
      plan.workingLinks[item.externalId] = newLink;
      stats.updated += 1;
      report({
        kind: "update",
        source: sourceName,
        externalId: item.externalId,
        familyId: item.familyId,
        date: item.write.date,
        payee: item.write.payee,
        amount: item.write.amount,
        ...(item.notesCleared ? { notesCleared: true } : {}),
      });
    }
    await checkpoint();
  }

  for (const batch of chunk(plan.deletes)) {
    await family.deleteTransactions(batch.map((item) => item.familyId));
    for (const item of batch) {
      delete links[item.externalId];
      stats.deleted += 1;
      report({
        kind: "delete",
        source: sourceName,
        externalId: item.externalId,
        familyId: item.familyId,
      });
    }
    await checkpoint();
  }

  // Every remote batch succeeded, so the planned link set is now safe to persist.
  for (const id of Object.keys(links)) if (!(id in plan.workingLinks)) delete links[id];
  for (const [id, link] of Object.entries(plan.workingLinks)) links[id] = link;
}

export async function syncAll(
  family: LunchMoneyApi,
  sources: Source[],
  state: SyncState,
  options: SyncOptions = {},
): Promise<{ state: SyncState; stats: SyncStats }> {
  const nextState = cloneState(state);
  const stats = emptyStats();
  const now = options.now ?? new Date();
  const dryRun = options.dryRun === true;
  const shareNotes = options.shareNotes ?? true;
  const [familyAccountId, ...accountIds] = await Promise.all([
    family.accountId(),
    ...sources.map((source) => source.api.accountId()),
  ]);
  if (new Set(accountIds).size !== accountIds.length)
    throw new Error("Duplicate source budget accountId values are not allowed");
  if (accountIds.includes(familyAccountId))
    throw new Error("The Family budget cannot also be configured as a private source budget");

  // Validate every saved destination binding before reading or mutating any
  // source. This makes a changed destination fail consistently even when
  // --full was requested, and prevents an earlier source from being changed
  // before a later source's configuration error is discovered.
  for (const [sourceIndex, accountId] of accountIds.entries()) {
    const source = sources[sourceIndex];
    if (!source) throw new Error(`Source lookup failed for account ${accountId}`);
    const prior = state.sources[String(accountId)];
    const binding = prior?.binding;
    if (!binding) continue;
    if (binding.familyBudgetId !== familyAccountId)
      throw new Error(
        `Source '${source.config.name}' is bound to Family budget ${binding.familyBudgetId}, but the current Family budget is ${familyAccountId}. Use a separate --state for the new destination and reconcile old copies separately.`,
      );
    if (binding.familyAccountId !== source.config.familyAccountId)
      throw new Error(
        `Source '${source.config.name}' is bound to Family manual account ${binding.familyAccountId}, but the configured manual account is ${source.config.familyAccountId}. Use a separate --state for the new destination and reconcile old copies separately.`,
      );
  }

  const familyCategories = await family.categories();
  // Dry runs use this private catalog to model categories created by earlier sources.
  const dryRunCategories = familyCategories.map((category) => ({ ...category }));
  let nextDryVirtualId = -1;
  const report = (operation: SyncOperation) => options.onOperation?.(operation);
  const checkpoint = async () => {
    if (!dryRun) await options.onCheckpoint?.(cloneState(nextState));
  };

  for (const [sourceIndex, accountId] of accountIds.entries()) {
    const source = sources[sourceIndex];
    if (!source) throw new Error(`Source lookup failed for account ${accountId}`);
    const key = String(accountId);
    const prior = nextState.sources[key] ?? { links: {} };
    nextState.sources[key] = prior;
    const tagName = options.sharedTag ?? "Shared";
    const normalizedTagName = tagName.toLocaleLowerCase();
    const matches = (await source.api.tags()).filter(
      (candidate) => candidate.name.toLocaleLowerCase() === normalizedTagName,
    );
    const tag = matches[0];
    const sourceLabel = `Source '${source.config.name}' (account ${accountId})`;
    if (!tag)
      throw new Error(
        `${sourceLabel} is missing the '${tagName}' tag (capitalization does not matter)`,
      );
    if (matches.length > 1)
      throw new Error(
        `${sourceLabel} has ambiguous matches for the '${tagName}' tag. Rename the duplicates, then retry.`,
      );
    if (tag.archived_at != null)
      throw new Error(
        `${sourceLabel} has an archived '${tagName}' tag. Unarchive it or configure another tag, then retry.`,
      );
    const destinationBinding = {
      familyBudgetId: familyAccountId,
      familyAccountId: source.config.familyAccountId,
      sharedTag: tagName,
    };
    const expectedBinding = { ...destinationBinding, sharedTagId: tag.id, shareNotes };
    const bindingChanged =
      prior.binding !== undefined &&
      (prior.binding.sharedTag.toLocaleLowerCase() !== normalizedTagName ||
        prior.binding.sharedTagId !== tag.id ||
        (prior.binding.shareNotes ?? true) !== shareNotes);
    const full =
      options.full === true || prior.cursor === undefined || !prior.binding || bindingChanged;

    // Keep destination identity in partial checkpoints so a retry cannot
    // silently redirect already-created copies. Keep the previous settings
    // until every mutation succeeds, and force a full scan on retry.
    if (prior.binding === undefined) {
      prior.binding = destinationBinding;
      delete prior.cursor;
    } else if (bindingChanged) {
      delete prior.cursor;
    }
    const filters: TransactionFilters = full
      ? { tag_id: tag.id, ...INCLUDE_FLAGS }
      : { updated_since: prior.cursor as string, ...INCLUDE_FLAGS };
    const [rawTransactions, sourceCategories] = await Promise.all([
      source.api.transactions(filters),
      source.api.categories(),
    ]);
    let sourceTransactions = rawTransactions.filter((transaction) => !transaction.is_pending);
    if (!full) {
      const topLevelIds = new Set(sourceTransactions.map((transaction) => transaction.id));
      const parentIds = new Set<Id>();
      for (const transaction of sourceTransactions) {
        if (tagged(transaction, tag.id)) continue;
        const parentId = transaction.split_parent_id ?? transaction.group_parent_id;
        if (parentId !== null && parentId !== undefined && !topLevelIds.has(parentId))
          parentIds.add(parentId);
      }
      const hydratedParents = await Promise.all(
        [...parentIds].map(
          async (parentId) => [parentId, await source.api.transaction(parentId)] as const,
        ),
      );
      const parentById = new Map(
        hydratedParents.filter(([, parent]) => parent && !parent.is_pending),
      );
      // The incremental response is authoritative only for the changed child
      // itself. Use a targeted parent lookup to recover inheritance, but do
      // not merge the parent (or its children) into the observed rows: that
      // would incorrectly imply that unseen siblings were observed too.
      sourceTransactions = sourceTransactions.map((transaction) => {
        if (tagged(transaction, tag.id)) return transaction;
        const parentId = transaction.split_parent_id ?? transaction.group_parent_id;
        const parent =
          parentId === null || parentId === undefined ? undefined : parentById.get(parentId);
        return parent && tagged(parent, tag.id)
          ? { ...transaction, tag_ids: [...(transaction.tag_ids ?? []), tag.id] }
          : transaction;
      });
    }
    const roots = rootsOf(sourceTransactions, tag.id);
    const rootIds = new Set(roots.map((root) => root.id));
    const observedExternalIds = new Set<string>();
    for (const root of roots)
      for (const id of root.observed) observedExternalIds.add(externalId(accountId, id));
    const desired = new Map<string, { transaction: Transaction; rootId: Id }>();
    for (const root of roots)
      for (const transaction of root.items)
        desired.set(externalId(accountId, transaction.id), { transaction, rootId: root.id });
    const familyTransactions = full
      ? await family.transactions({
          manual_account_id: source.config.familyAccountId,
          include_group_children: true,
        })
      : (
          await Promise.all(
            [
              ...new Set(
                Object.entries(prior.links)
                  .filter(
                    ([id, link]) =>
                      desired.has(id) || observedExternalIds.has(id) || rootIds.has(link.rootId),
                  )
                  .map(([, link]) => link.familyId),
              ),
            ].map((id) => family.transaction(id)),
          )
        ).filter((transaction): transaction is Transaction => transaction !== undefined);
    const prefix = externalIdPrefix(accountId);
    const familyByExternal = new Map<string, Transaction>();
    const familyById = new Map<Id, Transaction>();
    for (const transaction of familyTransactions) {
      if (
        transaction.manual_account_id !== source.config.familyAccountId ||
        typeof transaction.external_id !== "string" ||
        !transaction.external_id.startsWith(prefix)
      )
        continue;
      const suffix = transaction.external_id.slice(prefix.length);
      const itemId = Number(suffix);
      if (!Number.isSafeInteger(itemId) || itemId <= 0 || String(itemId) !== suffix) continue;
      familyByExternal.set(transaction.external_id, transaction);
      familyById.set(transaction.id, transaction);
    }
    const usedCategoryIds = new Set<Id>();
    for (const item of desired.values())
      if (item.transaction.category_id != null) usedCategoryIds.add(item.transaction.category_id);
    // Must happen before any category, transaction, or deletion mutation for this source.
    const categoryResolution = preflightCategories(
      source.config.name,
      sourceCategories,
      dryRun ? dryRunCategories : familyCategories,
      usedCategoryIds,
    );
    const categoryBySourceId = new Map(
      categoryResolution.plans.map((plan) => [plan.sourceId, plan.categoryId]),
    );
    const links = prior.links;
    const transactionPlan = planTransactions(
      accountId,
      source.config.familyAccountId,
      roots,
      desired,
      categoryBySourceId,
      links,
      familyByExternal,
      familyById,
      full,
      shareNotes,
      stats,
    );
    if (dryRun) {
      for (const category of categoryResolution.creates) {
        stats.categories += 1;
        report({ kind: "create-category", source: source.config.name, category: category.path });
      }
      const localToDryId = new Map<Id, Id>();
      for (const category of categoryResolution.creates)
        localToDryId.set(category.virtualId, nextDryVirtualId--);
      for (const category of categoryResolution.creates) {
        const input = category.input;
        const dryId = localToDryId.get(category.virtualId);
        if (dryId === undefined)
          throw new Error(`Missing dry-run category ID for ${category.path}`);
        dryRunCategories.push({
          id: dryId,
          name: String(input.name),
          is_group: input.is_group === true,
          group_id:
            typeof input.group_id === "number"
              ? (localToDryId.get(input.group_id) ?? input.group_id)
              : null,
          is_income: input.is_income === true,
          exclude_from_budget: input.exclude_from_budget === true,
          exclude_from_totals: input.exclude_from_totals === true,
        });
      }
      for (const plan of transactionPlan.creates) {
        stats.created += 1;
        report({
          kind: "create",
          source: source.config.name,
          externalId: plan.externalId,
          date: plan.write.date,
          payee: plan.write.payee,
          amount: plan.write.amount,
        });
      }
      for (const plan of transactionPlan.updates) {
        stats.updated += 1;
        report({
          kind: "update",
          source: source.config.name,
          externalId: plan.externalId,
          familyId: plan.familyId,
          date: plan.write.date,
          payee: plan.write.payee,
          amount: plan.write.amount,
          ...(plan.notesCleared ? { notesCleared: true } : {}),
        });
      }
      for (const plan of transactionPlan.deletes) {
        stats.deleted += 1;
        report({
          kind: "delete",
          source: source.config.name,
          externalId: plan.externalId,
          familyId: plan.familyId,
        });
      }
      continue;
    }
    if (
      transactionPlan.creates.length > 0 ||
      (bindingChanged &&
        (categoryResolution.creates.length > 0 ||
          transactionPlan.updates.length > 0 ||
          transactionPlan.deletes.length > 0))
    ) {
      // A write can succeed before its checkpoint. Force a full retry even
      // if the failed run's settings are reverted.
      delete prior.cursor;
      await checkpoint();
    }
    const virtualToReal = new Map<Id, Id>();
    for (const category of categoryResolution.creates) {
      const input = { ...category.input };
      const realGroupId =
        typeof input.group_id === "number" ? virtualToReal.get(input.group_id) : undefined;
      if (realGroupId !== undefined) input.group_id = realGroupId;
      const created = await family.createCategory(input);
      virtualToReal.set(category.virtualId, created.id);
      if (!familyCategories.some((item) => item.id === created.id)) familyCategories.push(created);
      stats.categories += 1;
      report({ kind: "create-category", source: source.config.name, category: category.path });
      await checkpoint();
    }
    const resolveId = (id: Id) => virtualToReal.get(id) ?? id;
    for (const plan of transactionPlan.creates)
      plan.write.category_id =
        plan.write.category_id == null ? null : resolveId(plan.write.category_id);
    for (const plan of transactionPlan.updates)
      plan.write.category_id =
        plan.write.category_id == null ? null : resolveId(plan.write.category_id);
    await executeTransactionPlan(
      family,
      source.config.name,
      transactionPlan,
      links,
      stats,
      shareNotes,
      report,
      checkpoint,
    );
    // The cursor is based on the sync start, so changes made during this run are read next time.
    // A small overlap also tolerates timestamp precision and clock skew; external IDs keep it safe.
    prior.binding = expectedBinding;
    prior.cursor = new Date(now.getTime() - CURSOR_OVERLAP_MS).toISOString();
    nextState.sources[key] = prior;
    await checkpoint();
  }
  return { state: dryRun ? cloneState(state) : nextState, stats };
}
