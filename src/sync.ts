import type {
  Category,
  Id,
  LunchMoneyApi,
  SourceConfig,
  SyncLink,
  SyncState,
  SyncStats,
  Transaction,
  TransactionWrite,
} from "./types.js";

type Source = { config: SourceConfig; api: LunchMoneyApi };
type Root = { id: Id; items: Transaction[]; observed: Set<Id>; complete: boolean };

const INCLUDE_FLAGS = {
  include_pending: true,
  include_split_parents: true,
  include_group_children: true,
  include_children: true,
} as const;

const emptyStats = (): SyncStats => ({ created: 0, updated: 0, deleted: 0, unchanged: 0 });

function externalId(accountId: Id, itemId: Id): string {
  return `lmshare:${accountId}:${itemId}`;
}

function amountKey(value: string | number): string {
  const text = String(value).trim();
  if (!/^[+-]?\d+(?:\.\d+)?$/.test(text)) return text;
  const negative = text.startsWith("-");
  const unsigned = text.replace(/^[+-]/, "");
  const [whole, fraction = ""] = unsigned.split(".");
  const normalizedWhole = (whole ?? "0").replace(/^0+(?=\d)/, "");
  const normalizedFraction = fraction.replace(/0+$/, "");
  return `${negative ? "-" : ""}${normalizedWhole}${normalizedFraction ? `.${normalizedFraction}` : ""}`;
}

function tagged(transaction: Transaction, tagId: Id): boolean {
  return transaction.tag_ids?.includes(tagId) ?? false;
}

function rootIdOf(transaction: Transaction): Id {
  return transaction.split_parent_id ?? transaction.group_parent_id ?? transaction.id;
}

function rootsOf(transactions: Transaction[], tagId: Id): Root[] {
  const grouped = new Map<Id, Transaction[]>();
  for (const transaction of transactions) {
    const id = rootIdOf(transaction);
    const list = grouped.get(id) ?? [];
    list.push(transaction);
    grouped.set(id, list);
  }

  const roots: Root[] = [];
  for (const [id, candidates] of grouped) {
    const parent = candidates.find((transaction) => transaction.id === id);
    const directTagged = candidates.filter((transaction) => tagged(transaction, tagId));
    if (parent && tagged(parent, tagId) &&
        (parent.is_split_parent || parent.is_group_parent || (parent.children?.length ?? 0) > 0)) {
      const children = parent.children?.length
        ? parent.children
        : candidates.filter((transaction) => transaction.id !== parent.id);
      roots.push({ id, items: uniqueTransactions(children), observed: new Set(candidates.map((item) => item.id)), complete: parent.children !== undefined || candidates.length > 1 });
    } else if (parent && tagged(parent, tagId)) {
      roots.push({ id, items: [parent], observed: new Set(candidates.map((item) => item.id)), complete: true });
    } else {
      // This also handles a child returned after its parent was updated. A child
      // carrying the tag is authoritative as a normal transaction in that case.
      roots.push({ id, items: uniqueTransactions(directTagged), observed: new Set(candidates.map((item) => item.id)), complete: parent !== undefined && !(parent.is_split_parent || parent.is_group_parent) });
    }
  }
  return roots;
}

function uniqueTransactions(transactions: Transaction[]): Transaction[] {
  const seen = new Set<Id>();
  return transactions.filter((transaction) => {
    if (seen.has(transaction.id)) return false;
    seen.add(transaction.id);
    return true;
  });
}

type CategoryInfo = { category: Category; group?: Category };

function categoryIndex(categories: Category[]): Map<Id, CategoryInfo> {
  const result = new Map<Id, CategoryInfo>();
  const visit = (category: Category, group?: Category) => {
    result.set(category.id, { category, ...(group ? { group } : {}) });
    for (const child of category.children ?? []) visit(child, category.is_group ? category : group);
  };
  for (const category of categories) visit(category);
  for (const info of result.values()) {
    if (!info.category.is_group && !info.group && info.category.group_id != null) {
      const group = result.get(info.category.group_id)?.category;
      if (group?.is_group) result.set(info.category.id, { category: info.category, group });
    }
  }
  return result;
}

function sameName(categories: Category[], name: string): Category | undefined {
  for (const info of categoryIndex(categories).values()) if (info.category.name === name) return info.category;
  return undefined;
}

function categoryFlags(category: Category): Record<string, unknown> {
  const result: Record<string, unknown> = { name: category.name, is_group: category.is_group };
  for (const field of ["is_income", "exclude_from_budget", "exclude_from_totals"] as const) {
    if (category[field] !== undefined) result[field] = category[field];
  }
  return result;
}

async function categoryFor(
  sourceCategoryId: Id | null | undefined,
  sourceCategories: Category[],
  family: LunchMoneyApi,
  familyCategories: Category[],
): Promise<Id | null> {
  if (sourceCategoryId == null) return null;
  const sourceInfo = categoryIndex(sourceCategories).get(sourceCategoryId);
  if (!sourceInfo) throw new Error(`Source category ${sourceCategoryId} was not returned by Lunch Money`);
  const sourceCategory = sourceInfo.category;
  if (sourceInfo.group) {
    let targetGroup = [...categoryIndex(familyCategories).values()]
      .map((info) => info.category).find((category) => category.is_group && category.name === sourceInfo.group?.name);
    if (!targetGroup) {
      if (sameName(familyCategories, sourceInfo.group.name)) {
        throw new Error(`Family category '${sourceInfo.group.name}' exists at the wrong hierarchy`);
      }
      targetGroup = await family.createCategory(categoryFlags(sourceInfo.group));
      if (!familyCategories.some((category) => category.id === targetGroup?.id)) familyCategories.push(targetGroup);
    }
    let targetChild = [...categoryIndex(familyCategories).values()]
      .find((info) => !info.category.is_group && info.category.name === sourceCategory.name && info.group?.id === targetGroup?.id)?.category;
    if (!targetChild) {
      if (sameName(familyCategories, sourceCategory.name)) {
        throw new Error(`Family category '${sourceCategory.name}' exists at the wrong hierarchy`);
      }
      targetChild = await family.createCategory({
        ...categoryFlags(sourceCategory),
        is_group: false,
        group_id: targetGroup.id,
      });
      if (!familyCategories.some((category) => category.id === targetChild?.id)) familyCategories.push(targetChild);
    }
    return targetChild.id;
  }
  const target = [...categoryIndex(familyCategories).values()]
    .find((info) => !info.category.is_group && info.category.name === sourceCategory.name && !info.group && info.category.group_id == null)?.category;
  if (target) return target.id;
  if (sameName(familyCategories, sourceCategory.name)) {
    throw new Error(`Family category '${sourceCategory.name}' exists at the wrong hierarchy`);
  }
  const created = await family.createCategory({ ...categoryFlags(sourceCategory), is_group: false });
  if (!familyCategories.some((category) => category.id === created.id)) familyCategories.push(created);
  return created.id;
}

function writeFor(
  transaction: Transaction,
  accountId: Id,
  familyAccountId: Id,
  categoryId: Id | null,
): TransactionWrite {
  const write: TransactionWrite = {
    date: transaction.date,
    amount: transaction.amount,
    currency: transaction.currency,
    payee: transaction.payee,
    notes: transaction.notes ?? null,
    category_id: categoryId,
    manual_account_id: familyAccountId,
    external_id: externalId(accountId, transaction.id),
  };
  if (transaction.status === "reviewed" || transaction.status === "unreviewed") write.status = transaction.status;
  return write;
}

function sameWrite(transaction: Transaction, write: TransactionWrite): boolean {
  if (transaction.date !== write.date || amountKey(transaction.amount) !== amountKey(write.amount) ||
      transaction.currency !== write.currency || transaction.payee !== write.payee ||
      (transaction.notes ?? null) !== (write.notes ?? null) ||
      (transaction.category_id ?? null) !== (write.category_id ?? null) ||
      transaction.manual_account_id !== write.manual_account_id || transaction.external_id !== write.external_id) {
    return false;
  }
  return write.status === undefined || transaction.status === write.status;
}

function cloneState(state: SyncState): SyncState {
  const sources: SyncState["sources"] = {};
  for (const [key, source] of Object.entries(state.sources)) {
    sources[key] = { ...(source.cursor !== undefined ? { cursor: source.cursor } : {}), links: { ...source.links } };
  }
  return { version: 1, sources };
}

export async function syncAll(
  family: LunchMoneyApi,
  sources: Source[],
  state: SyncState,
  options: { full?: boolean; now?: Date; sharedTag?: string } = {},
): Promise<{ state: SyncState; stats: SyncStats }> {
  const nextState = cloneState(state);
  const stats = emptyStats();
  const now = options.now ?? new Date();

  const [familyAccountId, ...accountIds] = await Promise.all([
    family.accountId(),
    ...sources.map((source) => source.api.accountId()),
  ]);
  if (new Set(accountIds).size !== accountIds.length) {
    throw new Error("Duplicate source budget accountId values are not allowed");
  }
  if (accountIds.includes(familyAccountId)) {
    throw new Error("The Family budget cannot also be configured as a private source budget");
  }
  const familyCategories = await family.categories();

  for (const [sourceIndex, source] of sources.entries()) {
    const accountId = accountIds[sourceIndex]!;
    const key = String(accountId);
    const prior = nextState.sources[key] ?? { links: {} };
    const full = options.full === true || prior.cursor === undefined;
    const sharedTag = options.sharedTag ?? "Shared";
    const tag = (await source.api.tags()).find((candidate) => candidate.name === sharedTag);
    if (!tag) throw new Error(`Source account ${accountId} is missing the exact '${sharedTag}' tag`);

    const filters: Record<string, string | number | boolean> = full
      ? { tag_id: tag.id, ...INCLUDE_FLAGS }
      : { updated_since: prior.cursor as string, ...INCLUDE_FLAGS };
    const sourceTransactions = await source.api.transactions(filters);
    const sourceCategories = await source.api.categories();
    const familyTransactions = full
      ? await family.transactions({ manual_account_id: source.config.familyAccountId })
      : [];
    const prefix = `lmshare:${accountId}:`;
    const familyByExternal = new Map<string, Transaction>();
    for (const transaction of familyTransactions) {
      if (transaction.manual_account_id === source.config.familyAccountId &&
          typeof transaction.external_id === "string" && transaction.external_id.startsWith(prefix)) {
        familyByExternal.set(transaction.external_id, transaction);
      }
    }

    const roots = rootsOf(sourceTransactions, tag.id);
    const desired = new Map<string, { transaction: Transaction; rootId: Id }>();
    for (const root of roots) {
      for (const transaction of root.items) {
        const id = externalId(accountId, transaction.id);
        desired.set(id, { transaction, rootId: root.id });
      }
    }

    const changedRootIds = new Set(roots.map((root) => root.id));
    const rootInfo = new Map(roots.map((root) => [root.id, root]));
    const links = prior.links;
    const deletedFamilyIds = new Set<Id>();
    const rootsToProcess = full ? new Set<number>(changedRootIds) : changedRootIds;
    if (full) for (const link of Object.values(links)) rootsToProcess.add(link.rootId);

    for (const rootId of rootsToProcess) {
      const desiredForRoot = [...desired.entries()].filter(([, item]) => item.rootId === rootId);
      const desiredKeys = new Set(desiredForRoot.map(([id]) => id));
      for (const [id, link] of Object.entries(links)) {
        const root = rootInfo.get(rootId);
        const itemId = Number(id.slice(prefix.length));
        const staleForRoot = root?.complete === true || (root?.observed.has(itemId) ?? false);
        if (link.rootId !== rootId || desiredKeys.has(id) || !staleForRoot) continue;
        if (deletedFamilyIds.has(link.familyId)) {
          delete links[id];
          continue;
        }
        await family.deleteTransaction(link.familyId);
        deletedFamilyIds.add(link.familyId);
        stats.deleted += 1;
        delete links[id];
      }
      for (const [id, item] of desiredForRoot) {
        const categoryId = await categoryFor(item.transaction.category_id, sourceCategories, family, familyCategories);
        const write = writeFor(item.transaction, accountId, source.config.familyAccountId, categoryId);
        const linked = links[id];
        const existing = full
          ? familyByExternal.get(id) ?? (linked ? familyTransactions.find((transaction) => transaction.id === linked.familyId) : undefined)
          : undefined;
        if (!existing) {
          if (linked && !full) {
            await family.updateTransaction(linked.familyId, write);
            stats.updated += 1;
            links[id] = { familyId: linked.familyId, rootId } satisfies SyncLink;
          } else {
            const created = await family.createTransaction(write);
            stats.created += 1;
            links[id] = { familyId: created.id, rootId } satisfies SyncLink;
            familyByExternal.set(id, created);
          }
        } else if (sameWrite(existing, write)) {
          stats.unchanged += 1;
          links[id] = { familyId: existing.id, rootId } satisfies SyncLink;
        } else {
          const updated = await family.updateTransaction(existing.id, write);
          stats.updated += 1;
          links[id] = { familyId: updated.id, rootId } satisfies SyncLink;
          familyByExternal.set(id, updated);
        }
      }
    }

    if (full) {
      const desiredKeys = new Set(desired.keys());
      for (const [id, transaction] of familyByExternal) {
        if (desiredKeys.has(id) || deletedFamilyIds.has(transaction.id)) continue;
        await family.deleteTransaction(transaction.id);
        deletedFamilyIds.add(transaction.id);
        stats.deleted += 1;
      }
      for (const [id, link] of Object.entries(links)) {
        if (!desiredKeys.has(id)) {
          if (!deletedFamilyIds.has(link.familyId) && !familyByExternal.has(id)) {
            await family.deleteTransaction(link.familyId);
            deletedFamilyIds.add(link.familyId);
            stats.deleted += 1;
          }
          delete links[id];
        }
      }
    }

    prior.cursor = new Date(now.getTime() - 1000).toISOString();
    nextState.sources[key] = prior;
  }
  return { state: nextState, stats };
}
