import { preflightCategories } from "./categories.js";
import { familyTransactionsForSync } from "./family.js";
import {
  executeTransactionPlan,
  externalId,
  externalIdPrefix,
  planTransactions,
  previewTransactions,
} from "./reconciliation.js";
import { loadRoots } from "./transactions.js";
import type {
  Id,
  LunchMoneyApi,
  SourceConfig,
  SyncOperation,
  SyncOptions,
  SyncState,
  SyncStats,
  Transaction,
} from "./types.js";

type Source = { config: SourceConfig; api: LunchMoneyApi };
const CURSOR_OVERLAP_MS = 1_000;
const emptyStats = (): SyncStats => ({
  created: 0,
  adopted: 0,
  updated: 0,
  deleted: 0,
  unchanged: 0,
  categories: 0,
});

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
    const [roots, sourceCategories] = await Promise.all([
      loadRoots(source.api, tag.id, full ? undefined : prior.cursor),
      source.api.categories(),
    ]);
    const rootIds = new Set(roots.map((root) => root.id));
    const observedExternalIds = new Set<string>();
    for (const root of roots)
      for (const id of root.observed) observedExternalIds.add(externalId(accountId, id));
    const desired = new Map<string, { transaction: Transaction; rootId: Id }>();
    for (const root of roots)
      for (const transaction of root.items)
        desired.set(externalId(accountId, transaction.id), { transaction, rootId: root.id });
    const linkedIds = new Set<Id>();
    let linkCount = 0;
    if (!full) {
      for (const [id, link] of Object.entries(prior.links)) {
        linkCount++;
        if (desired.has(id) || observedExternalIds.has(id) || rootIds.has(link.rootId))
          linkedIds.add(link.familyId);
      }
    }
    const familyTransactions = await familyTransactionsForSync(
      family,
      source.config.familyAccountId,
      full,
      linkedIds,
      linkCount,
    );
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
      previewTransactions(transactionPlan, source.config.name, stats, report);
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
