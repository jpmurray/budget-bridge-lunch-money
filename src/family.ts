import { type Id, type LunchMoneyApi, TRANSACTION_PAGE_SIZE, type Transaction } from "./types.js";

export async function familyTransactionsForSync(
  family: Pick<LunchMoneyApi, "transactions" | "transaction">,
  familyAccountId: Id,
  full: boolean,
  linkedIds: Set<Id>,
  linkCount: number,
): Promise<Transaction[]> {
  // Saved links approximate the size of a dedicated payer account. Leave
  // small runs on direct lookups because unrelated rows can add extra pages.
  const estimatedPages = Math.ceil(linkCount / TRANSACTION_PAGE_SIZE);
  if (!full && (linkedIds.size < 10 || linkedIds.size <= estimatedPages)) {
    const transactions = await Promise.all([...linkedIds].map((id) => family.transaction(id)));
    return transactions.filter((transaction) => transaction !== undefined);
  }

  const transactions = await family.transactions({
    manual_account_id: familyAccountId,
    include_group_children: true,
  });
  if (full) return transactions;

  // Keep incremental candidates and their order the same as the individual lookup path.
  const byId = new Map<Id, Transaction>();
  for (const transaction of transactions) {
    if (linkedIds.has(transaction.id)) byId.set(transaction.id, transaction);
  }
  return [...linkedIds]
    .map((id) => byId.get(id))
    .filter((transaction) => transaction !== undefined);
}
