# SR-08 — Genesis Replacement Rewires `prev_hash` Without Re-Sealing

> **Status:** 🟢 FIXED — Phase 3 (GREEN) complete (2026-12-14)
> **Severity:** 🟠 High *(latent — current callers avoid the path)*
> **Category:** `ledger-integrity` · `latent`
> **Confirmed:** 2026-11-16 (source-level review against codebase)
> **Source:** External LLM security/compatibility review, confirmed (qualified)

## Summary

Flutter's `_buildAndPersistGenesis()` unconditionally deletes any existing genesis
blocks and then rewrites day-block 1's `prev_hash` to point at the new genesis
**without re-computing that day block's seal**. `prev_hash` is a sealed field, so
this corrupts the chain linkage if it ever runs against a non-empty chain.

## What breaks

- If this path runs on a chain that already has a day block, block 1's stored
  seal no longer matches its (rewritten) `prev_hash` — the chain fails verification.
- It is currently **latent**: cloud-restore and raw-chain/v2 import callers pass
  `keepExistingGenesis: true`, so `_buildAndPersistGenesis()` is only invoked when
  no genesis exists (or `keepExistingGenesis == false`). It is still an unsafe
  code path and a stale comment ("Update block 1's prev_hash…").

## Where documented

- `phpoc-flutter/lib/services/onboarding_service.dart` — `_buildAndPersistGenesis()`
  runs `DELETE FROM blocks WHERE block_type = 'genesis'` and then
  `UPDATE blocks SET prev_hash = ? WHERE block_type = 'day' AND block_index = 1`
  (no reseal of block 1).
- `phpoc-flutter/lib/services/onboarding_service.dart` (~162, ~508, ~566) — callers
  pass `keepExistingGenesis: true`, and `_postImportSetup()` only calls
  `_buildAndPersistGenesis()` when `!preserveGenesis`.

## Required to fix

- Remove the day-block-1 `prev_hash` rewrite entirely (a fresh genesis should only
  be created on an empty chain), or make it impossible to invoke against a non-empty
  chain.
- If replacement is ever legitimately needed, re-seal every affected block after
  rewiring `prev_hash`.

## Estimated effort

Low — delete the unsafe `UPDATE` and add a guard asserting the chain is empty
before genesis replacement.

## Dependencies

- Related to `SR-06` (genesis construction) — both live in the same
  `_buildAndPersistGenesis()` flow and should be cleaned up together.

## Exploration log

- **2026-12-10 — Phase 1 (test-exploration) blueprint:** `docs/planning/SR06_SR08_GENESIS_PARITY_PHASE1.md` (Group F, F1–F6) — handled together with SR-06 because both live in `_buildAndPersistGenesis()`. Assertions: the day-block-1 `prev_hash` UPDATE is removed (F1), genesis replacement against a non-empty chain is refused (F2), empty-chain creation still succeeds (F3), `keepExistingGenesis:true` never deletes/rewrites (F4), post-restore linkage intact (F5), stale comment removed (F6).
- **2026-12-14 — Phase 3 (GREEN):** `_buildAndPersistGenesis` rewritten around the canonical `LedgerChain.buildGenesisBlock` constructor; it no longer issues the unconditional `DELETE FROM blocks WHERE block_type='genesis'` + `UPDATE … prev_hash` for day-block-1. `buildGenesisBlock` throws when the chain already has blocks (`getBlockCount() > 0`), and the reworked persist path only inserts on an empty chain — making the unsafe rewrite path unreachable. Group F (F1–F6) GREEN.

## Resolution

Fixed (2026-12-14). The day-block-1 `prev_hash` rewrite is gone: genesis creation now
routes through `LedgerChain.buildGenesisBlock`, which refuses to run against a
non-empty chain (`getBlockCount() > 0`), so genesis replacement can no longer corrupt
block-1 linkage without re-sealing. The stale "Update block 1's prev_hash…" path and
comment were removed with the rewrite.
