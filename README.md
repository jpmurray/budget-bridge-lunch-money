# Lunch Money Budget Bridge

**Share selected expenses with your partner without sharing your entire budget.**

Add the `Shared` tag to an expense in your private Lunch Money budget, then run Budget Bridge. It copies that expense into your shared **Family** budget under the person who paid.

You can use Budget Bridge on your own first and add your partner later.

> Budget Bridge is an unofficial community tool. It runs locally from your computer's terminal and is not affiliated with Lunch Money.

## How it works

- Each person keeps their own private Lunch Money budget.
- Both people use a shared budget, called **Family** in this guide.
- Family has a manual **Paid by...** account for each person.
- Only posted transactions tagged `Shared` are copied.
- Changes to the original expense are reflected the next time Budget Bridge runs.

The **Paid by...** accounts show who paid for each shared expense. They do not expose your real bank balances or calculate how much you owe each other.

## Before you start

You will need:

- [Node.js](https://nodejs.org/) 20 or newer
- A private Lunch Money budget for each participating person
- A shared Lunch Money budget for the household
- A computer trusted by everyone whose API key will be stored on it

For genuine privacy, each person should have access only to their own private budget and the shared Family budget.

## Set up Lunch Money

### 1. Create the sharing tag

In each participating private budget, create a tag named **Shared**.

You can choose another name later by changing `LM_SHARED_TAG` in `.env`. Each private budget needs exactly one matching tag, ignoring capitalization. The tag must be active.

### 2. Create the payer accounts

In Family, create one **manually managed Cash account** for each person, such as:

- **Paid by Partner 1**
- **Paid by Partner 2**

For each account:

- Set the starting balance to **0**.
- Choose your usual currency.
- Leave **Do not track transactions** turned off.

It is normal for these account balances to become negative as expenses are copied.

## Install Budget Bridge

Open a terminal in the downloaded Budget Bridge folder and run:

```sh
npm install
cp .env.example .env
npm run build
```

Budget Bridge is now installed, but it still needs your API keys and payer account IDs.

## Connect your budgets

### 1. Create API keys

Create an [API key in Lunch Money](https://support.lunchmoney.app/miscellaneous/developer-api) for:

- Family
- Partner 1's private budget
- Partner 2's private budget, if participating

Lunch Money keys belong to the budget that is open when you create them, so switch to the correct budget before creating each one.

### 2. Fill in `.env`

Open `.env` in a text editor and add the Family and Partner 1 API keys. Add Partner 2's key only if they are participating:

```dotenv
LM_FAMILY_TOKEN=your-family-budget-key
LM_SHARED_TAG=Shared
LM_SHARE_NOTES=true
LM_PARTNER1_TOKEN=your-private-budget-key
LM_PARTNER1_FAMILY_ACCOUNT_ID=
# Optional Partner 2 settings:
LM_PARTNER2_TOKEN=
LM_PARTNER2_FAMILY_ACCOUNT_ID=
```

Keep this file private. Budget Bridge reads it automatically, and Git is configured to ignore it.

### 3. Find the payer account IDs

List the manual accounts in Family. Only `LM_FAMILY_TOKEN` needs to be filled in for this step.

```sh
npm start -- --list-accounts
```

Find each **Paid by...** account in the result and copy its `id` into `.env`. Each participating partner needs a different account ID.

```dotenv
LM_PARTNER1_FAMILY_ACCOUNT_ID=123456
LM_PARTNER2_FAMILY_ACCOUNT_ID=789012
```

### Using Budget Bridge on your own

If only Partner 1 is participating, leave both `LM_PARTNER2_...` values blank in `.env`. Fill in both values whenever Partner 2 is ready to participate.

## Preview your first sync

In your private budget, add the **Shared** tag to a posted expense. Pending expenses are skipped until Lunch Money posts them.

Preview what Budget Bridge plans to do:

```sh
npm start -- --dry-run
```

A dry run reads your budgets but does not change Family or save sync progress.

If the preview looks right, run the sync:

```sh
npm start
```

Budget Bridge will copy the expense and print a short summary.

## Everyday use

Run `npm start` whenever you want to bring Family up to date.

| What you want to do | What to do in your private budget |
| --- | --- |
| Share an expense | Add the `Shared` tag. |
| Correct an expense | Edit the original expense. |
| Stop sharing an expense | Remove the `Shared` tag. Its Family copy is permanently deleted on the next run. |

The private-budget transaction remains the original. Changes made directly to its Family copy may be overwritten.

### What gets copied

Budget Bridge copies dates, amounts, currencies, payees, notes, categories, and review status. Missing categories are created in Family. Split and grouped expenses are copied as individual line items.

Attachments, recurring links, other tags, and pending transactions are not copied.

### Keep notes private

Set `LM_SHARE_NOTES=false` in `.env` to leave notes blank. This also **clears existing notes on synced Family copies**, including notes edited directly in Family. Private originals keep their notes. Preview with `npm start -- --dry-run` and look for `notes=cleared`. Omitting the setting or setting it to `true` copies notes from the originals.

Changing this setting, replacing the sharing tag or upgrading from a state file without tag IDs triggers a full audit. Review planned deletions before syncing, since an audit also removes copies of permanently deleted originals.

### After permanently deleting an original

Lunch Money does not provide deleted transactions in its normal change feed. After permanently deleting an original expense, run a full audit so Budget Bridge can remove its Family copy:

```sh
npm start -- --full
```

Running a full audit occasionally is also a useful consistency check.

## Optional: run it on a schedule

A scheduler may start commands from a different folder, so use absolute paths for the executable, environment file, and state file. For example:

```sh
/usr/local/bin/node /absolute/path/to/budget-bridge/dist/src/cli.js --env /absolute/path/to/budget-bridge/.env --state /absolute/path/to/budget-bridge/.lmbridge-state.json
```

Adjust those paths for your computer.

**Always use the exact same state path for manual and scheduled runs.** The state file remembers sync progress and ensures overlapping real runs share the same lock. This project provides the command only; it does not create or configure a scheduled job.

## Recovering state or removing a partner

Pause scheduled runs while changing the setup.

**If the state file is lost**, restore a trusted backup if available. Check the Family budget, payer accounts and sharing tag first. Without saved state, the bridge cannot detect a change of destination. Preview a full audit with `npm start -- --full --dry-run`. Use the same `--env` and `--state` paths as your scheduled run if you use custom paths.

The audit matches existing copies by their bridge IDs in each configured payer account. It also proposes permanent deletion of copies whose originals are gone or no longer shared. Review the planned deletions before running `npm start -- --full` to rebuild the links. Keep any older state file until you have verified the result.

**To stop syncing Partner 2**, clear both Partner 2 settings. Existing Family copies and saved links remain. Even a full audit skips an unconfigured partner.

To remove those copies too, keep Partner 2 configured while they remove the sharing tag from their originals, including split or group parents. Preview a full audit, check the planned changes for both partners, then run it and verify the result before clearing the settings. Partner 1 is required.

## Command reference

Run options after `npm start --`:

| Option | Purpose |
| --- | --- |
| `--dry-run` or `-n` | Preview changes without writing to Family or state. |
| `--full` | Audit all shared expenses and find permanently deleted originals. |
| `--list-accounts` | List Family manual accounts without reading or writing sync state. |
| `--verbose` or `-v` | Show individual operations during a real run. |
| `--env PATH` | Load settings from another `.env` file. |
| `--state PATH` | Use another sync state file. |
| `--help` or `-h` | Show built-in help. |

Verbose output can include payees and amounts, so treat those logs as private financial information.

## If something goes wrong

- **Budget Bridge says `.env` is missing:** confirm `.env` is in the folder where you run Budget Bridge, or pass its path with `--env`.
- **A value is missing or invalid:** check that Family and Partner 1 have nonblank API keys and positive numeric account IDs. If Partner 2 is participating, both Partner 2 values are required.
- **A payer account is unavailable:** run `npm start -- --list-accounts`. Check that each payer has a distinct, active manual account with transaction tracking enabled.
- **Invalid state:** keep the file and restore a trusted backup if available. If you need to rebuild, follow the recovery steps above with a separate state path.
- **A category conflicts:** follow the error message to rename or move the category in Family, then try again.
- **Another run is active:** wait for it to finish, then retry.
- **A run was interrupted:** run the same command again. If a run stopped while creating copies, the next run automatically audits that partner's full history. This can also remove copies of permanently deleted originals. Use `--dry-run` first to preview the changes.
- **The Family budget or a payer account changed:** Budget Bridge stops before writing to the new destination. Restore the previous setting to continue, or start again with a separate state file.

Keep `.env` secret and keep `.lmbridge-state.json` so Budget Bridge can remember its progress.
