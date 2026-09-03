import type {
  Category, CategoryWrite, Id, LunchMoneyApi, SourceConfig, SyncLink, SyncOperation,
  SyncOptions, SyncState, SyncStats, Transaction, TransactionFilters, TransactionWrite,
} from "./types.js";

type Source = { config: SourceConfig; api: LunchMoneyApi };
type Root = { id: Id; items: Transaction[]; observed: Set<Id>; complete: boolean };
type CategoryInfo = { category: Category; group?: Category };
const INCLUDE_FLAGS = { include_split_parents: true, include_group_children: true, include_children: true } as const;
const emptyStats = (): SyncStats => ({ created: 0, adopted: 0, updated: 0, deleted: 0, unchanged: 0, categories: 0 });

function externalId(accountId: Id, itemId: Id): string { return `lmshare:${accountId}:${itemId}`; }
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
function tagged(transaction: Transaction, tagId: Id): boolean { return transaction.tag_ids?.includes(tagId) ?? false; }
function rootIdOf(transaction: Transaction): Id { return transaction.split_parent_id ?? transaction.group_parent_id ?? transaction.id; }
function uniqueTransactions(items: Transaction[]): Transaction[] {
  const seen = new Set<Id>();
  return items.filter((item) => !seen.has(item.id) && (seen.add(item.id), true));
}

/* Embedded children are normalized to a parent relationship when the API omits it. */
function rootsOf(transactions: Transaction[], tagId: Id): Root[] {
  const grouped = new Map<Id, Transaction[]>();
  const add = (item: Transaction, rootId?: Id, parent?: Transaction) => {
    if (item.is_pending) return;
    const root = rootId ?? rootIdOf(item);
    const normalized = rootId === undefined ? item : {
      ...item,
      ...(parent?.is_split_parent ? { split_parent_id: item.split_parent_id ?? root } : {}),
      ...(parent?.is_group_parent ? { group_parent_id: item.group_parent_id ?? root } : {}),
    };
    const list = grouped.get(root) ?? [];
    list.push(normalized); grouped.set(root, list);
    if (item.children !== undefined) for (const child of item.children) add(child, item.id, item);
  };
  for (const item of transactions) add(item);
  const roots: Root[] = [];
  for (const [id, candidates] of grouped) {
    const all = uniqueTransactions(candidates);
    const parent = all.find((item) => item.id === id);
    const hasChildren = parent?.children !== undefined;
    const structuralParent = parent && (hasChildren || parent.is_split_parent || parent.is_group_parent);
    if (structuralParent) {
      const children = (hasChildren ? parent.children ?? [] : all.filter((item) => item.id !== parent.id)).filter((item) => !item.is_pending);
      roots.push({ id, items: uniqueTransactions(tagged(parent, tagId) ? children : children.filter((item) => tagged(item, tagId))), observed: new Set(all.map((item) => item.id)), complete: hasChildren || all.length > 1 });
    } else {
      roots.push({ id, items: uniqueTransactions(all.filter((item) => tagged(item, tagId))), observed: new Set(all.map((item) => item.id)), complete: parent !== undefined });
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
  for (const info of result.values()) if (!info.category.is_group && !info.group && info.category.group_id != null) {
    const group = result.get(info.category.group_id)?.category;
    if (group?.is_group) result.set(info.category.id, { category: info.category, group });
  }
  return result;
}
function categoryPath(info: CategoryInfo): string { return info.group ? `${info.group.name} > ${info.category.name}` : info.category.name; }
function categoryFlags(category: Category): CategoryWrite {
  const result: CategoryWrite = { name: category.name, is_group: category.is_group };
  for (const field of ["is_income", "exclude_from_budget", "exclude_from_totals"] as const) if (category[field] !== undefined) result[field] = category[field];
  return result;
}

type CategoryPlan = { sourceId: Id; path: string; categoryId: Id };
type CategoryCreate = { path: string; input: CategoryWrite; virtualId: Id };
function preflightCategories(source: string, sourceCategories: Category[], familyCategories: Category[], usedIds: Set<Id>): { plans: CategoryPlan[]; creates: CategoryCreate[] } {
  const sourceIndex = categoryIndex(sourceCategories); const familyIndex = categoryIndex(familyCategories);
  const familyEntries = [...familyIndex.values()]; const plans: CategoryPlan[] = []; const creates: CategoryCreate[] = [];
  const virtualByPath = new Map<string, Id>(); let virtualId = -1;
  const fail = (path: string, reason = "exists at the wrong hierarchy") => { throw new Error(`Source '${source}' category '${path}' ${reason}`); };
  const sameName = (name: string) => familyEntries.filter((info) => info.category.name === name);
  const exactGroup = (name: string) => familyEntries.filter((info) => info.category.is_group && info.category.name === name);
  const exactStandalone = (name: string) => familyEntries.find((info) => !info.category.is_group && !info.group && info.category.group_id == null && info.category.name === name);
  const groupTarget = (group: Category, path: string): Id => {
    const matches = exactGroup(group.name);
    if (sameName(group.name).some((info) => !info.category.is_group) || matches.length > 1) fail(path);
    if (matches[0]) return matches[0].category.id;
    const existing = virtualByPath.get(group.name); if (existing !== undefined) return existing;
    const id = virtualId--; virtualByPath.set(group.name, id); creates.push({ path: group.name, input: categoryFlags(group), virtualId: id }); return id;
  };
  for (const sourceId of usedIds) {
    const info = sourceIndex.get(sourceId); if (!info) throw new Error(`Source '${source}' category '${sourceId}' was not returned by Lunch Money`);
    const path = categoryPath(info);
    if (info.category.is_group) { plans.push({ sourceId, path, categoryId: groupTarget(info.category, path) }); continue; }
    if (info.group) {
      const targetGroup = groupTarget(info.group, path);
      const matching = familyEntries.filter((candidate) => !candidate.category.is_group && candidate.category.name === info.category.name && candidate.group?.id === targetGroup);
      if (sameName(info.category.name).some((candidate) => candidate.category.is_group || candidate.group?.id !== targetGroup)) fail(path);
      let target = matching[0]?.category.id;
      if (target === undefined) {
        const key = `${info.group.name}\0${info.category.name}`; const existingVirtual = virtualByPath.get(key);
        if (existingVirtual !== undefined) target = existingVirtual;
        else { target = virtualId--; virtualByPath.set(key, target); creates.push({ path, input: { ...categoryFlags(info.category), is_group: false, group_id: targetGroup }, virtualId: target }); }
      }
      plans.push({ sourceId, path, categoryId: target });
    } else {
      const same = sameName(info.category.name); const target = exactStandalone(info.category.name);
      if (same.some((candidate) => candidate.category.is_group || candidate.group || candidate.category.group_id != null) || same.length > 1) fail(path);
      if (target) plans.push({ sourceId, path, categoryId: target.category.id });
      else {
        const existing = virtualByPath.get(info.category.name); const id = existing ?? virtualId--;
        if (existing === undefined) { virtualByPath.set(info.category.name, id); creates.push({ path, input: { ...categoryFlags(info.category), is_group: false }, virtualId: id }); }
        plans.push({ sourceId, path, categoryId: id });
      }
    }
  }
  return { plans, creates };
}

function writeFor(transaction: Transaction, accountId: Id, familyAccountId: Id, categoryId: Id | null): TransactionWrite {
  const write: TransactionWrite = { date: transaction.date, amount: amountKey(transaction.amount), currency: String(transaction.currency).toLowerCase() as TransactionWrite["currency"], payee: transaction.payee, notes: transaction.notes ?? "", category_id: categoryId, manual_account_id: familyAccountId, external_id: externalId(accountId, transaction.id) };
  if (transaction.status === "reviewed" || transaction.status === "unreviewed") write.status = transaction.status;
  return write;
}
function sameWrite(transaction: Transaction, write: TransactionWrite): boolean {
  return transaction.date === write.date && amountKey(transaction.amount) === amountKey(write.amount) && String(transaction.currency).toLowerCase() === String(write.currency).toLowerCase() && transaction.payee === write.payee && (transaction.notes ?? "") === (write.notes ?? "") && (transaction.category_id ?? null) === (write.category_id ?? null) && transaction.manual_account_id === write.manual_account_id && transaction.external_id === write.external_id && (write.status === undefined || transaction.status === write.status);
}
function cloneState(state: SyncState): SyncState {
  const sources: SyncState["sources"] = {};
  for (const [key, value] of Object.entries(state.sources)) sources[key] = { ...(value.cursor !== undefined ? { cursor: value.cursor } : {}), links: { ...value.links } };
  return { version: 1, sources };
}
function chunk<T>(items: T[], size = 100): T[][] { const result: T[][] = []; for (let index = 0; index < items.length; index += size) result.push(items.slice(index, index + size)); return result; }
type CreatePlan = { externalId: string; rootId: Id; write: TransactionWrite };
type UpdatePlan = { externalId: string; rootId: Id; familyId: Id; write: TransactionWrite };
type DeletePlan = { externalId: string; familyId: Id };

export async function syncAll(family: LunchMoneyApi, sources: Source[], state: SyncState, options: SyncOptions = {}): Promise<{ state: SyncState; stats: SyncStats }> {
  const nextState = cloneState(state); const stats = emptyStats(); const now = options.now ?? new Date(); const dryRun = options.dryRun === true;
  const [familyAccountId, ...accountIds] = await Promise.all([family.accountId(), ...sources.map((source) => source.api.accountId())]);
  if (new Set(accountIds).size !== accountIds.length) throw new Error("Duplicate source budget accountId values are not allowed");
  if (accountIds.includes(familyAccountId)) throw new Error("The Family budget cannot also be configured as a private source budget");
  const familyCategories = await family.categories();
  // Dry runs use this private catalog to model categories created by earlier sources.
  const dryRunCategories = familyCategories.map((category) => ({ ...category }));
  let nextDryVirtualId = -1;
  const report = (operation: SyncOperation) => options.onOperation?.(operation);
  const checkpoint = async () => { if (!dryRun) await options.onCheckpoint?.(cloneState(nextState)); };

  for (const [sourceIndex, source] of sources.entries()) {
    const accountId = accountIds[sourceIndex]!; const key = String(accountId); const prior = nextState.sources[key] ?? { links: {} }; nextState.sources[key] = prior;
    const full = options.full === true || prior.cursor === undefined; const tagName = options.sharedTag ?? "Shared";
    const tag = (await source.api.tags()).find((candidate) => candidate.name === tagName);
    if (!tag) throw new Error(`Source '${source.config.name}' (account ${accountId}) is missing the exact '${tagName}' tag`);
    const filters: TransactionFilters = full ? { tag_id: tag.id, ...INCLUDE_FLAGS } : { updated_since: prior.cursor as string, ...INCLUDE_FLAGS };
    const [rawTransactions, sourceCategories] = await Promise.all([source.api.transactions(filters), source.api.categories()]);
    const sourceTransactions = rawTransactions.filter((transaction) => !transaction.is_pending);
    const familyTransactions = full ? await family.transactions({ manual_account_id: source.config.familyAccountId }) : [];
    const prefix = `lmshare:${accountId}:`; const familyByExternal = new Map<string, Transaction>();
    const familyById = new Map<Id, Transaction>();
    for (const transaction of familyTransactions) if (transaction.manual_account_id === source.config.familyAccountId && typeof transaction.external_id === "string" && transaction.external_id.startsWith(prefix)) familyByExternal.set(transaction.external_id, transaction);
    for (const transaction of familyTransactions) if (transaction.manual_account_id === source.config.familyAccountId) familyById.set(transaction.id, transaction);
    const roots = rootsOf(sourceTransactions, tag.id); const desired = new Map<string, { transaction: Transaction; rootId: Id }>();
    for (const root of roots) for (const transaction of root.items) desired.set(externalId(accountId, transaction.id), { transaction, rootId: root.id });
    const usedCategoryIds = new Set<Id>(); for (const item of desired.values()) if (item.transaction.category_id != null) usedCategoryIds.add(item.transaction.category_id);
    // Must happen before any category, transaction, or deletion mutation for this source.
    const categoryResolution = preflightCategories(source.config.name, sourceCategories, dryRun ? dryRunCategories : familyCategories, usedCategoryIds);
    const categoryBySourceId = new Map(categoryResolution.plans.map((plan) => [plan.sourceId, plan.categoryId]));
    const links = prior.links;
    // Planning must not make checkpoints claim remote work that has not succeeded.
    const workingLinks: Record<string, SyncLink> = { ...links };
    const createPlans: CreatePlan[] = []; const updatePlans: UpdatePlan[] = []; const deletePlans: DeletePlan[] = []; const deletedFamilyIds = new Set<Id>();
    const rootInfo = new Map(roots.map((root) => [root.id, root])); const rootsToProcess = new Set<number>(roots.map((root) => root.id));
    const desiredByRoot = new Map<Id, Array<[string, { transaction: Transaction; rootId: Id }]>>();
    for (const entry of desired) { const list = desiredByRoot.get(entry[1].rootId) ?? []; list.push(entry); desiredByRoot.set(entry[1].rootId, list); }
    const linksByRoot = new Map<Id, Array<[string, SyncLink]>>();
    for (const entry of Object.entries(workingLinks)) { const list = linksByRoot.get(entry[1].rootId) ?? []; list.push(entry); linksByRoot.set(entry[1].rootId, list); }
    if (full) for (const link of Object.values(links)) rootsToProcess.add(link.rootId);
    for (const rootId of rootsToProcess) {
      const desiredForRoot = desiredByRoot.get(rootId) ?? []; const desiredKeys = new Set(desiredForRoot.map(([id]) => id));
      for (const [id, link] of linksByRoot.get(rootId) ?? []) {
        if (link.rootId !== rootId || desiredKeys.has(id)) continue;
        const itemId = Number(id.slice(prefix.length)); const root = rootInfo.get(rootId);
        if (!full && !(root?.complete || root?.observed.has(itemId))) continue;
        if (deletedFamilyIds.has(link.familyId)) { delete workingLinks[id]; continue; }
        // A full Family scan is also restart recovery: do not issue DELETE for an
        // already absent target, but do clear the stale local link.
        if (full && !familyById.has(link.familyId)) { delete workingLinks[id]; delete links[id]; continue; }
        deletePlans.push({ externalId: id, familyId: link.familyId }); deletedFamilyIds.add(link.familyId); delete workingLinks[id];
      }
      for (const [id, item] of desiredForRoot) {
        const categoryId = item.transaction.category_id == null ? null : categoryBySourceId.get(item.transaction.category_id) ?? null;
        const write = writeFor(item.transaction, accountId, source.config.familyAccountId, categoryId); const linked = workingLinks[id];
        const existing = full ? familyByExternal.get(id) ?? (linked ? familyById.get(linked.familyId) : undefined) : undefined;
        if (existing) { workingLinks[id] = { familyId: existing.id, rootId }; if (sameWrite(existing, write)) { links[id] = { familyId: existing.id, rootId }; stats.unchanged += 1; } else updatePlans.push({ externalId: id, rootId, familyId: existing.id, write }); }
        else if (linked && !full) { updatePlans.push({ externalId: id, rootId, familyId: linked.familyId, write }); workingLinks[id] = { familyId: linked.familyId, rootId }; }
        else createPlans.push({ externalId: id, rootId, write });
      }
    }
    if (full) {
      const desiredKeys = new Set(desired.keys());
      for (const [id, transaction] of familyByExternal) if (!desiredKeys.has(id) && !deletedFamilyIds.has(transaction.id)) { deletePlans.push({ externalId: id, familyId: transaction.id }); deletedFamilyIds.add(transaction.id); }
      for (const [id, link] of Object.entries(workingLinks)) if (!desiredKeys.has(id)) {
        if (!deletedFamilyIds.has(link.familyId) && !familyByExternal.has(id) && familyById.has(link.familyId)) { deletePlans.push({ externalId: id, familyId: link.familyId }); deletedFamilyIds.add(link.familyId); }
        if (!familyById.has(link.familyId)) delete links[id];
        delete workingLinks[id];
      }
    }
    if (dryRun) {
      for (const category of categoryResolution.creates) { stats.categories += 1; report({ kind: "create-category", source: source.config.name, category: category.path }); }
      const localToDryId = new Map<Id, Id>();
      for (const category of categoryResolution.creates) localToDryId.set(category.virtualId, nextDryVirtualId--);
      for (const category of categoryResolution.creates) {
        const input = category.input;
        dryRunCategories.push({ id: localToDryId.get(category.virtualId)!, name: String(input.name), is_group: input.is_group === true, group_id: typeof input.group_id === "number" ? localToDryId.get(input.group_id) ?? input.group_id : null, is_income: input.is_income === true, exclude_from_budget: input.exclude_from_budget === true, exclude_from_totals: input.exclude_from_totals === true });
      }
      for (const plan of createPlans) { stats.created += 1; report({ kind: "create", source: source.config.name, externalId: plan.externalId, date: plan.write.date, payee: plan.write.payee, amount: plan.write.amount }); }
      for (const plan of updatePlans) { stats.updated += 1; report({ kind: "update", source: source.config.name, externalId: plan.externalId, familyId: plan.familyId, date: plan.write.date, payee: plan.write.payee, amount: plan.write.amount }); }
      for (const plan of deletePlans) { stats.deleted += 1; report({ kind: "delete", source: source.config.name, externalId: plan.externalId, familyId: plan.familyId }); }
      continue;
    }
    const virtualToReal = new Map<Id, Id>();
    for (const category of categoryResolution.creates) {
      const input = { ...category.input }; if (typeof input.group_id === "number" && virtualToReal.has(input.group_id)) input.group_id = virtualToReal.get(input.group_id)!;
      const created = await family.createCategory(input); virtualToReal.set(category.virtualId, created.id); if (!familyCategories.some((item) => item.id === created.id)) familyCategories.push(created); stats.categories += 1;
      report({ kind: "create-category", source: source.config.name, category: category.path }); await checkpoint();
    }
    const resolveId = (id: Id) => virtualToReal.get(id) ?? id;
    for (const plan of createPlans) plan.write.category_id = plan.write.category_id == null ? null : resolveId(plan.write.category_id);
    for (const plan of updatePlans) plan.write.category_id = plan.write.category_id == null ? null : resolveId(plan.write.category_id);
    for (const batch of chunk(createPlans)) {
      const outcomes = await family.createTransactions(batch.map((plan) => plan.write)); const byExternal = new Map(outcomes.map((outcome) => [outcome.externalId, outcome]));
      for (let index = 0; index < batch.length; index += 1) {
        const plan = batch[index]!; const outcome = byExternal.get(plan.externalId) ?? outcomes[index];
        if (!outcome) throw new Error(`Source '${source.config.name}' did not return a create outcome for ${plan.externalId}`);
        const newLink: SyncLink = { familyId: outcome.familyId, rootId: plan.rootId }; links[plan.externalId] = newLink; workingLinks[plan.externalId] = newLink; stats[outcome.created ? "created" : "adopted"] += 1;
        report({ kind: outcome.created ? "create" : "adopt", source: source.config.name, externalId: plan.externalId, familyId: outcome.familyId, date: plan.write.date, payee: plan.write.payee, amount: plan.write.amount });
      }
      await checkpoint();
    }
    for (const batch of chunk(updatePlans)) {
      await family.updateTransactions(batch.map((plan) => ({ id: plan.familyId, write: plan.write })));
      for (const plan of batch) { const newLink: SyncLink = { familyId: plan.familyId, rootId: plan.rootId }; links[plan.externalId] = newLink; workingLinks[plan.externalId] = newLink; stats.updated += 1; report({ kind: "update", source: source.config.name, externalId: plan.externalId, familyId: plan.familyId, date: plan.write.date, payee: plan.write.payee, amount: plan.write.amount }); }
      await checkpoint();
    }
    for (const batch of chunk(deletePlans)) {
      await family.deleteTransactions(batch.map((plan) => plan.familyId));
      for (const plan of batch) { delete links[plan.externalId]; stats.deleted += 1; report({ kind: "delete", source: source.config.name, externalId: plan.externalId, familyId: plan.familyId }); }
      await checkpoint();
    }
    // All planned link changes are now safe because every remote mutation batch succeeded.
    for (const id of Object.keys(links)) if (!(id in workingLinks)) delete links[id];
    for (const [id, link] of Object.entries(workingLinks)) links[id] = link;
    prior.cursor = new Date(now.getTime() - 1000).toISOString(); nextState.sources[key] = prior; await checkpoint();
  }
  return { state: dryRun ? cloneState(state) : nextState, stats };
}
