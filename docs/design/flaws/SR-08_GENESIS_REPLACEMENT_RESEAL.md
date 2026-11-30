# SR-08 — Genesis Replacement Rewires `prev_hash` Without Re-Sealing

> **Status:** 🟠 OPEN (unresolved)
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

_(to be filled during remediation)_

## Resolution

_(to be filled when resolved)_
