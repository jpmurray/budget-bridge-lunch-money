# Budget Bridge for Lunch Money

Share selected expenses with your partner while keeping the rest of your budget private.

Add the `Shared` tag to a transaction in your private budget, then run Budget Bridge. It copies the expense into your shared budget under the person who paid. You can start with just your own private budget and add your partner later.

Budget Bridge is an unofficial community tool. It runs from your computer’s terminal.

## 1. Prepare your budgets

In Lunch Money:

1. Create or choose your shared budget. We call it **Family** below.
2. Create a tag named **Shared** in each participating private budget.
3. In Family, create a **manually managed Cash account** for each person, named something like **Paid by Partner 1** or **Paid by Partner 2**.

For each Cash account, set the starting balance to **0**, choose your usual currency, and leave **Do not track transactions** turned off.

These accounts show who paid. Their balances may become negative as expenses are copied. They do not show your real bank balances or calculate what you owe each other.

For privacy, each partner should have access only to their own private budget and Family. Use a computer you both trust to run the tool.

## 2. Install and connect

You need Node.js 20 or newer. Open a terminal in the downloaded Budget Bridge folder and run:

```sh
npm install
cp config.example.json config.json
cp .env.example .env
npm run build
```

Create an [API key in Lunch Money](https://support.lunchmoney.app/miscellaneous/developer-api) for Family and for each participating private budget. Switch to the correct budget before creating each key.

Open `.env` and add the keys after the equals signs. The sharing tag defaults to `Shared`; change it there if you use another tag. Leave the account IDs blank for the moment.

```dotenv
LM_FAMILY_TOKEN=your-family-budget-key
LM_SHARED_TAG=Shared
LM_PARTNER1_TOKEN=your-private-budget-key
LM_PARTNER1_FAMILY_ACCOUNT_ID=
LM_PARTNER2_TOKEN=your-partners-private-budget-key
LM_PARTNER2_FAMILY_ACCOUNT_ID=
```

If you are testing alone, leave both `LM_PARTNER2_…` values blank. Keep `.env` private; Budget Bridge reads it automatically and it is ignored by Git.

Next, find the account numbers for the **Paid by…** accounts in Family. This is a one-time lookup; replace `YOUR_FAMILY_API_KEY` directly in this command because `curl` does not load `.env`:

```sh
curl -s https://api.lunchmoney.dev/v2/manual_accounts \
  -H "Authorization: Bearer YOUR_FAMILY_API_KEY"
```

In the result, find each account by name and note its `id`. Put those numbers in `.env` as `LM_PARTNER1_FAMILY_ACCOUNT_ID` and, when configured, `LM_PARTNER2_FAMILY_ACCOUNT_ID`.

**Testing alone?** Remove the entire `partner2` entry from `sources`, including the comma between the two entries. You can add it back when your partner is ready.

## 3. Preview your first sync

Tag a posted expense **Shared** in your private budget. Pending expenses are skipped until they post.

Preview the changes without applying them:

```sh
npm start -- --dry-run
```

Check the preview, then copy the expenses into Family:

```sh
npm start
```

## Everyday use

Run `npm start` whenever you want to update Family. Changes are copied only when you run the tool.

If you use a scheduled-job runner, give it absolute paths so it does not depend on a working directory. For example:

```sh
/usr/local/bin/node /absolute/path/to/budget-bridge/dist/src/cli.js --config /absolute/path/to/budget-bridge/config.json --state /absolute/path/to/budget-bridge/.lmbridge-state.json
```

Use that exact same `--state` path for manual and scheduled runs. The shared state file also ensures overlapping real runs use the same lock.

- **Share an expense:** add the `Shared` tag in your private budget.
- **Correct an expense:** edit the original in your private budget. Edits to the Family copy may be overwritten.
- **Stop sharing an expense:** remove the tag. The next run permanently deletes its Family copy.

Dates, amounts, payees, notes, categories, and review status are copied. Missing categories are created in Family. Split and grouped expenses appear as individual line items. Attachments, recurring links, and other tags are not copied.

After deleting an original transaction entirely, run this to remove its Family copy too:

```sh
npm start -- --full
```

It is also useful to run this occasionally to check all shared expenses.

## If something goes wrong

- **A `.env` value is missing:** check the `.env` beside `config.json`. Family and every partner included in `config.json` need nonblank values.
- **A category conflicts:** follow the error message to rename or move the category in Family, then retry.
- **Another run is active:** wait for it to finish, then retry.
- **A run was interrupted:** run the same command again.
- **You changed the Family budget or a payer’s account:** the tool stops to avoid mixing destinations. Restore the previous settings to continue your existing setup.

Keep using the same Budget Bridge folder, and keep the `.lmbridge-state.json` file it creates so it can remember your progress.
