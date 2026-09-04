# Budget Bridge for Lunch Money

Budget Bridge is an unofficial community tool for Lunch Money. It is a small one-way CLI for three budgets: two private budgets and one shared Family budget. Tag a private transaction `Shared`; the next run creates or updates its Family copy in that person's manual account. Remove the tag and the copy is removed. Categories are matched by exact name and group, and missing Family categories are created automatically.

The executable is named `lmbridge`; the local-development examples below invoke it through `npm start`.

The private budgets remain inaccessible to each other. The process holding all three API tokens is the only bridge.

Both Lunch Money ownership arrangements are supported: all three budgets may be owned under one paid login, or each partner may own their private budget separately while either partner owns Family and shares it with the other. API tokens are scoped to a budget, not to this topology, so the tool always needs one token created while switched into each of the three budgets.

For actual mutual privacy, each partner must administer only their own private budget and collaborate only on Family. A login that administers both private budgets can see both of them regardless of this tool. The machine running the sync also holds all three tokens and must be trusted by both partners.

## Setup

Requirements: Node.js 20 or newer.

1. In each private budget, create a tag named `Shared`. Tag matching is case-insensitive, so `shared` works too.
2. In Family, create one manual account per payer, such as `Paid by Partner 1` and `Paid by Partner 2`.
3. Create one [API token](https://support.lunchmoney.app/miscellaneous/developer-api) in each of the three budgets. Tokens are budget-specific.
4. Find the two Family manual-account IDs:

   ```sh
   curl -s https://api.lunchmoney.dev/v2/manual_accounts \
     -H "Authorization: Bearer $LM_FAMILY_TOKEN"
   ```

5. Install and configure:

   ```sh
   npm install
   cp config.example.json config.json
   npm run build
   ```

   Put the account IDs in `config.json`. Keep tokens out of that file; export the environment variables named by the config:

   ```sh
   export LM_FAMILY_TOKEN="..."
   export LM_PARTNER1_TOKEN="..."
   export LM_PARTNER2_TOKEN="..."
   npm start
   ```

The first run performs a full import and writes `.lmbridge-state.json`. Later runs ask Lunch Money only for transactions changed since the prior run. The cursor is recorded from the start of each successful run with a one-second overlap, so transactions changed while a sync is running are picked up next time; stable external IDs make re-reading that small overlap safe. Start with a plan: `npm start -- --dry-run` (or `-n`) prints the operations without changing Family or the state file; inspect it, then run normally. Schedule `npm start` with cron, launchd, or your preferred job runner.

Use `--verbose` only when operation-level detail is needed. It includes payees and amounts, so treat terminal logs as private financial data. The default real run prints only a summary. Writes are batched and retried by the API adapter; checkpoints are saved atomically as work completes. If a run is interrupted, rerun it to resume from the last checkpoint (a subsequent full audit can reconcile anything left over).

Run `npm start -- --full` occasionally, and after permanently deleting a private source transaction. The API has no deletion feed, so only a full audit can discover a source transaction that has vanished entirely.

## Guarantees and boundaries

- Copies use `lmbridge:<source-budget-account-id>:<source-transaction-id>` as their Family `external_id`. Lunch Money enforces uniqueness, so identical purchases and overlapping IDs between private budgets do not collide.
- Only transactions in the configured Family manual accounts with that exact source-budget prefix are updated or deleted.
- Date, amount, currency, payee, notes, review status, and category are synchronized. A shared split/group is copied as its individual child transactions, preserving the line items without recreating the grouping container.
- Pending transactions are deliberately excluded from synchronization; wait until Lunch Money posts a transaction before tagging it `Shared`.
- If a category name already exists at a different hierarchy in Family, the source run stops before making changes so you can resolve the ambiguity explicitly.
- The source is authoritative. Edits made directly to imported Family copies can be overwritten.
- Attachments, recurring links, and non-`Shared` tags are intentionally not copied.

Lunch Money API deletions are permanent. Removing the tag deletes the Family copy; permanently deleting a source transaction is discovered only by `--full`, which scans the source and removes an orphaned copy. Run a full audit periodically and after permanent source deletion. Start with a developer/test budget and inspect a dry run before using real data. The tool targets the current [v2 API](https://lunchmoney.dev/introduction), which Lunch Money continues to evolve.

## Development

```sh
npm test
npm run check
npm run format
```
