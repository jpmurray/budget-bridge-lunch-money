import type { Id, LunchMoneyApi, Transaction, TransactionFilters } from "./types.js";

export type Root = { id: Id; items: Transaction[]; observed: Set<Id>; complete: boolean };

const INCLUDE_FLAGS = {
  include_split_parents: true,
  include_group_children: true,
  include_children: true,
} as const;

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

export async function loadRoots(
  api: LunchMoneyApi,
  tagId: Id,
  cursor: string | undefined,
): Promise<Root[]> {
  const filters: TransactionFilters =
    cursor === undefined
      ? { tag_id: tagId, ...INCLUDE_FLAGS }
      : { updated_since: cursor, ...INCLUDE_FLAGS };
  const rawTransactions = await api.transactions(filters);
  const sourceTransactions = rawTransactions.filter((transaction) => !transaction.is_pending);
  if (cursor === undefined) return rootsOf(sourceTransactions, tagId);

  const topLevelIds = new Set(sourceTransactions.map((transaction) => transaction.id));
  const parentIds = new Set<Id>();
  for (const transaction of sourceTransactions) {
    if (tagged(transaction, tagId)) continue;
    const parentId = transaction.split_parent_id ?? transaction.group_parent_id;
    if (parentId !== null && parentId !== undefined && !topLevelIds.has(parentId))
      parentIds.add(parentId);
  }
  const hydratedParents = await Promise.all(
    [...parentIds].map(async (parentId) => [parentId, await api.transaction(parentId)] as const),
  );
  const parentById = new Map(hydratedParents.filter(([, parent]) => parent && !parent.is_pending));
  // The incremental response is authoritative only for the changed child
  // itself. Use a targeted parent lookup to recover inheritance, but do
  // not merge the parent (or its children) into the observed rows: that
  // would incorrectly imply that unseen siblings were observed too.
  const hydrated = sourceTransactions.map((transaction) => {
    if (tagged(transaction, tagId)) return transaction;
    const parentId = transaction.split_parent_id ?? transaction.group_parent_id;
    const parent =
      parentId === null || parentId === undefined ? undefined : parentById.get(parentId);
    return parent && tagged(parent, tagId)
      ? { ...transaction, tag_ids: [...(transaction.tag_ids ?? []), tagId] }
      : transaction;
  });
  return rootsOf(hydrated, tagId);
}
