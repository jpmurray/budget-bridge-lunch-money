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
npm run build
```

Create an [API key in Lunch Money](https://support.lunchmoney.app/miscellaneous/developer-api) for Family and for each participating private budget. Switch to the correct budget before creating each key.

Enter the keys in your terminal, replacing the example text inside the quotes:

```sh
export LM_FAMILY_TOKEN="your-family-budget-key"
export LM_PARTNER1_TOKEN="your-private-budget-key"
export LM_PARTNER2_TOKEN="your-partners-private-budget-key"
```

If you are testing alone, skip the last line. Keep these keys private. You will need to enter them again when opening a new terminal.

Next, find the account numbers for the **Paid by…** accounts in Family:

```sh
curl -s https://api.lunchmoney.dev/v2/manual_accounts \
  -H "Authorization: Bearer $LM_FAMILY_TOKEN"
```

In the result, find each account by name and note its `id`.

Open `config.json` and replace each example `familyAccountId` with the matching account’s `id`. Keep the API keys out of this file.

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

- **A key is missing:** enter the keys again in your terminal. Only include partners in `config.json` whose keys are available.
- **A category conflicts:** follow the error message to rename or move the category in Family, then retry.
- **Another run is active:** wait for it to finish, then retry.
- **A run was interrupted:** run the same command again.
- **You changed the Family budget or a payer’s account:** the tool stops to avoid mixing destinations. Restore the previous settings to continue your existing setup.

Keep using the same Budget Bridge folder, and keep the `.lmbridge-state.json` file it creates so it can remember your progress.
