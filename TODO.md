# Budget Bridge improvements

Ordered by likely benefit for the effort involved. Privacy and data integrity take priority when effort is similar.

## First pass

- [x] **1. Reject duplicate payer IDs** (small). Compare parsed IDs so formatting differences cannot put both partners' expenses in one account.
- [x] **2. Restrict deletion to bridge IDs** (small). Require an exact source namespace, canonical positive transaction ID and matching manual account. Preserve malformed and foreign records during full audits.
- [x] **3. Recover interrupted creates** (small). Save a checkpoint without a cursor before creating copies. Verify that removing the tag before retrying still removes the Family copy.
- [x] **4. Document recovery and partner removal** (small). Explain how to preview a rebuild, what happens to existing copies and when to keep the old state.

## Follow-up work

- [x] **5. Track the sharing tag by ID** (medium). Reject ambiguous or archived matches, handle older state and run a full reconciliation when the ID changes.
- [x] **6. Validate saved state more strictly** (small). Check cursor timestamps, source IDs and link keys before making requests. Cover legacy state and provide actionable errors.
- [x] **7. Run checks in CI** (small). Run `npm ci`, `npm run check` and `npm test` on pull requests without budget credentials.
- [x] **8. Verify payer accounts and list them from the CLI** (medium). Reuse one Family account lookup for setup and validation before writes. Remove the need to paste API keys into shell commands.
- [x] **9. Make sharing notes optional** (medium). Decide how to handle previously copied notes, show the effect in dry runs and reconcile existing copies when the setting changes.
- [x] **10. Reduce calls on large incremental runs** (medium). Compare individual lookups with paginated account scans using request counts. Keep ownership checks identical on both paths.
- [x] **11. Simplify sync orchestration** (large). Extract transaction normalization, category planning and reconciliation in separate steps. Share operation reporting between previews and real runs.
