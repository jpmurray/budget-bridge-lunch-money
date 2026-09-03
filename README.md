# Lunch Money private → shared sync

A small one-way CLI for three Lunch Money budgets: two private budgets and one shared Family budget. Tag a private transaction `Shared`; the next run creates or updates its Family copy in that person's manual account. Remove the tag and the copy is removed. Categories are matched by exact name and group, and missing Family categories are created automatically.

The private budgets remain inaccessible to each other. The process holding all three API tokens is the only bridge.

Both Lunch Money ownership arrangements are supported: all three budgets may be owned under one paid login, or each partner may own their private budget separately while either partner owns Family and shares it with the other. API tokens are scoped to a budget, not to this topology, so the tool always needs one token created while switched into each of the three budgets.

For actual mutual privacy, each partner must administer only their own private budget and collaborate only on Family. A login that administers both private budgets can see both of them regardless of this tool. The machine running the sync also holds all three tokens and must be trusted by both partners.

## Setup

Requirements: Node.js 20 or newer.

1. In each private budget, create a tag named `Shared`.
2. In Family, create one manual account per payer, such as `Paid by Me` and `Paid by Wife`.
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
   export LM_ME_TOKEN="..."
   export LM_WIFE_TOKEN="..."
   npm start
   ```

The first run performs a full import and writes `.lmshare-state.json`. Later runs ask Lunch Money only for transactions changed since the prior run. Schedule `npm start` with cron, launchd, or your preferred job runner.

Run `npm start -- --full` occasionally, and after permanently deleting a private source transaction. The API has no deletion feed, so only a full audit can discover a source transaction that has vanished entirely.

## Guarantees and boundaries

- Copies use `lmshare:<source-budget-account-id>:<source-transaction-id>` as their Family `external_id`. Lunch Money enforces uniqueness, so identical purchases and overlapping IDs between private budgets do not collide.
- Only transactions in the configured Family manual accounts with that exact source-budget prefix are updated or deleted.
- Date, amount, currency, payee, notes, review status, and category are synchronized. A shared split/group is copied as its individual child transactions, preserving the line items without recreating the grouping container.
- The source is authoritative. Edits made directly to imported Family copies can be overwritten.
- Attachments, recurring links, and non-`Shared` tags are intentionally not copied.

Lunch Money API deletions are permanent. Start with a developer/test budget and inspect the first run before using real data. The tool targets the current [v2 API](https://lunchmoney.dev/introduction), which Lunch Money continues to evolve.

## Development

```sh
npm test
npm run check
```
