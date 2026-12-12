import type { Root } from "./transactions.js";
import type {
  Id,
  LunchMoneyApi,
  SyncLink,
  SyncOperation,
  SyncStats,
  Transaction,
  TransactionWrite,
} from "./types.js";

const EXTERNAL_ID_NAMESPACE = "lmbridge";

export function externalIdPrefix(accountId: Id): string {
  return `${EXTERNAL_ID_NAMESPACE}:${accountId}:`;
}

export function externalId(accountId: Id, itemId: Id): string {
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

export function planTransactions(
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
        // Forget links to missing transactions or transactions we no longer own.
        delete workingLinks[id];
        continue;
      }
      if (deletedFamilyIds.has(link.familyId)) {
        delete workingLinks[id];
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
      } else {
        creates.push({ externalId: id, rootId, write });
      }
    }
  }

  if (full) {
    // The root pass handled saved links. A full scan also finds unlinked copies.
    for (const [id, transaction] of familyByExternal) {
      if (desired.has(id) || deletedFamilyIds.has(transaction.id)) continue;
      deletes.push({ externalId: id, familyId: transaction.id });
      deletedFamilyIds.add(transaction.id);
    }
  }

  return { creates, updates, deletes, workingLinks };
}

type TransactionReport =
  | ({ kind: "create" | "adopt" | "update"; familyId?: Id; notesCleared?: true } & Pick<
      CreatePlan,
      "externalId" | "write"
    >)
  | ({ kind: "delete" } & DeletePlan);

const OPERATION_STAT = {
  create: "created",
  adopt: "adopted",
  update: "updated",
  delete: "deleted",
} as const;

function transactionReporter(
  source: string,
  stats: SyncStats,
  report: (operation: SyncOperation) => void,
): (item: TransactionReport) => void {
  return (item) => {
    const { kind, externalId, familyId } = item;
    stats[OPERATION_STAT[kind]] += 1;
    report({
      kind,
      source,
      externalId,
      ...(familyId === undefined ? {} : { familyId }),
      ...(item.kind === "delete"
        ? {}
        : {
            date: item.write.date,
            payee: item.write.payee,
            amount: item.write.amount,
            ...(item.notesCleared ? { notesCleared: true } : {}),
          }),
    });
  };
}

export function previewTransactions(
  plan: TransactionPlan,
  sourceName: string,
  stats: SyncStats,
  report: (operation: SyncOperation) => void,
): void {
  const reportTransaction = transactionReporter(sourceName, stats, report);
  for (const item of plan.creates) reportTransaction({ kind: "create", ...item });
  for (const item of plan.updates) reportTransaction({ kind: "update", ...item });
  for (const item of plan.deletes) reportTransaction({ kind: "delete", ...item });
}

export async function executeTransactionPlan(
  family: LunchMoneyApi,
  sourceName: string,
  plan: TransactionPlan,
  links: Record<string, SyncLink>,
  stats: SyncStats,
  shareNotes: boolean,
  report: (operation: SyncOperation) => void,
  checkpoint: () => Promise<void>,
): Promise<void> {
  const reportTransaction = transactionReporter(sourceName, stats, report);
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
      reportTransaction({
        kind: outcome.created ? "create" : "adopt",
        ...item,
        familyId: outcome.familyId,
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
      reportTransaction({ kind: "update", ...item });
    }
    await checkpoint();
  }

  for (const batch of chunk(plan.deletes)) {
    await family.deleteTransactions(batch.map((item) => item.familyId));
    for (const item of batch) {
      delete links[item.externalId];
      reportTransaction({ kind: "delete", ...item });
    }
    await checkpoint();
  }

  // Every remote batch succeeded, so the planned link set is now safe to persist.
  for (const id of Object.keys(links)) if (!(id in plan.workingLinks)) delete links[id];
  for (const [id, link] of Object.entries(plan.workingLinks)) links[id] = link;
}
