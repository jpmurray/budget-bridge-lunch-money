# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

### Added

- List Family manual accounts with `--list-accounts` using only the Family token. Check payer availability before syncing.
- Support `LM_SHARE_NOTES=false` to omit private notes and clear notes on existing Family copies. Previews flag affected updates.
- Run type checks, formatting checks and tests on pull requests with Node.js 20 and 24.
- One-way synchronization of tagged private-budget transactions into payer-specific manual accounts in a shared Family budget.
- Incremental synchronization with saved cursors, plus full audits for permanently deleted source transactions.
- Synchronization of dates, amounts, currencies, payees, notes, review status, categories, splits, and grouped transactions.
- Automatic creation of missing Family categories with conflict detection before mutation.
- Stable, source-namespaced external IDs and adoption of existing matching Family transactions.
- Dry-run planning, verbose operation output, concise summaries, and credential-safe CLI errors.
- Batched Lunch Money API writes with pagination, bounded retries, rate-limit handling, shared request pacing, cancellation, and response deadlines.
- Atomic state checkpoints, destination-binding metadata, owner-only state permissions on POSIX, and exclusive state-file locking for real runs.
- Required `.env` loading from the default location or an absolute custom path.
- A tracked `.env.example` for Family and partner API keys, the shared tag, and Family account IDs.
- The `dotenv` parser as a pinned production dependency.
- Automated coverage for API behavior, CLI orchestration, configuration, locking, request scheduling, state recovery, and synchronization edge cases.

### Changed

- Use a paginated payer-account scan for large incremental runs when fewer requests are expected. Only touched links participate in incremental reconciliation.
- Separate source transaction loading, category planning and reconciliation. Share transaction reporting between previews and real runs.
- Renamed the project and executable to Lunch Money Budget Bridge and `lmbridge`.
- Use neutral partner labels and match the configured sharing tag case-insensitively.
- Preserve individual line items when copying split and grouped expenses.
- Read API keys and configurable values exclusively from `.env`; shell environment variables are ignored.
- Configure Partner 1 and optional Partner 2 directly through fixed `.env` variables.
- Fail on missing or unreadable `.env` files and missing, blank, or invalid required values before locking state or creating API clients.
- Document `.env` setup, the one-time account lookup, and scheduled runs with absolute paths and a shared state path.

### Fixed

- Track sharing tag IDs and reconcile when a tag is recreated or note sharing changes. Reject archived or ambiguous sharing tags.
- Reject invalid saved source IDs, mismatched transaction keys and malformed timestamps before contacting Lunch Money.
- Reject duplicate payer account IDs before connecting to Lunch Money.
- Ignore malformed or foreign bridge IDs when reconciling Family copies.
- Save recovery state before creating transactions so a retry can remove copies unshared after an interruption.
- Prevent updates, deletions, or adoption when a linked Family transaction no longer belongs to the configured source account.
- Preserve links correctly when source transactions are regrouped or ungrouped, including cleanup of children that inherited the sharing tag.
- Hydrate changed split and group children without requiring a broad Family scan.
- Reconcile stale adopted copies before recording them and keep failed adoption work retryable.
- Retain completed source checkpoints when a later source or mutation batch fails.
- Recover safely from legacy or partial state and require full reconciliation when binding metadata or the sharing tag changes.
- Detect destination-budget and manual-account changes before any remote mutation.
- Include grouped children in full Family scans so orphaned copies are removed.
- Hold and release the state lock across state loading, synchronization, checkpoints, and final saves, while recovering stale locks.
- Coordinate request pacing and rate-limit cooldowns across all Lunch Money clients and apply deadlines to stalled response bodies.

### Removed

- The redundant `config.json` file and `--config` option; use `.env` and `--env PATH` instead.
