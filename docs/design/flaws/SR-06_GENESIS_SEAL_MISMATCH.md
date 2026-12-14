# SR-06 — Flutter Genesis Seal Input vs Stored `data_enc` Mismatch

> **Status:** 🟢 FIXED — Phase 3 (GREEN) complete (2026-12-14)
> **Severity:** 🟠 High
> **Category:** `cross-client` · `seal`
> **Confirmed:** 2026-11-16 (source-level review against codebase)
> **Source:** External LLM security/compatibility review, independently confirmed

## Summary

Flutter's onboarding builds the genesis block's seal over a payload that includes
a `date` field, but persists only `{"seed": …}` in the block's `data_enc`. On
export/reconstruction the `date` (and the nested `identity` object) cannot be
recovered, so the genesis is re-verified over a *different* map than it was sealed
over.

## What breaks

- Export → import → verify fails for Flutter-created genesis blocks: the seal was
  computed over `{type, day_index, date, prev_hash, entries}` but the reconstructed
  map omits `date`, so the recomputed seal does not match `blockId`.
- The portable genesis `identity` object (`recovery_seed_enc`, `identity_pub_key`,
  `identity_secret_enc_fallback`) is unrecoverable from `data_enc`, breaking
  cross-client genesis parity.

## Where documented

- `phpoc-flutter/lib/services/onboarding_service.dart` — `_buildAndPersistGenesis()`
  seals over `{type, day_index, date, prev_hash, entries}` (includes `date`), then
  sets `data_enc = base64(json({'seed': encryptedSeed}))` (no `date`, no `identity`).
- `phpoc-flutter/lib/core/utils/phpsec_format.dart` — `blockToMap()` omits `date`
  for genesis (data_enc has none) and only carries the nested `identity` if present
  in `data_enc`; the comment "genesis is sealed without date on the Flutter side"
  contradicts the onboarding code that *does* seal with `date`.
- `phpoc-flutter/lib/data/ledger/chain.dart` (~line 36) — genesis seal whitelist
  `['type','day_index','date','prev_hash','entries','original_hash']` (date "included
  when present").
- `phpoc-flutter/lib/data/ledger/chain.dart` — `buildGenesisBlock()` is a second,
  divergent genesis constructor (no `date`, but full `identity`/`format_version`/
  `username`/`email`), distinct from the onboarding manual payload.

## Required to fix

- Make the genesis seal input and the stored `data_enc` agree: either store the full
  sealed map (including `date` and the nested `identity`) in `data_enc`, or stop
  sealing `date` into the genesis payload.
- Unify the two divergent genesis constructors (`chain.dart` vs onboarding) into one
  canonical genesis shape that matches the portable format.
- Fix the misleading comment in `phpsec_format.dart`.

## Estimated effort

Medium — touches onboarding genesis construction, the export/reconstruction path,
and likely `verify()`; requires a cross-client genesis round-trip test.

## Dependencies

- Related to the canonical-seal work (ADR-029/029a) and `I-17` (genesis hash field
  name). Should be resolved together with the genesis-parity cleanup.

## Exploration log

- **2026-12-10 — Phase 1 (test-exploration) blueprint:** `docs/planning/SR06_SR08_GENESIS_PARITY_PHASE1.md` — 54 assertions across groups A–G, converging Flutter's fresh-genesis path on the canonical nested-`identity` shape (Web `buildGenesisBlock` = reference). Key finding: all three clients seal `date` for genesis (whitelist `{type, day_index, date, prev_hash, entries, original_hash}`), and `identity` is OUTSIDE the seal; Flutter's `_buildAndPersistGenesis` additionally never generates an identity secret and seals `identity_seal` over `data_enc` with MK (divergent). Open decision: option (c) — introduce the device identity secret (matches Flutter AGENTS "genesis wire identity is nested" invariant, unblocks SR-04/SR-03/WI-3).
- **2026-12-10 — Phase 2 (RED):** `phpoc-flutter/test/services/sr06_sr08_genesis_parity_test.dart` — 54 tests, `+18 -36` RED-by-design.
- **2026-12-14 — Phase 3 (GREEN):** `chain.dart buildGenesisBlock` unified into the single canonical nested-`identity` constructor (seals `{type, day_index, date, prev_hash, entries}`, `identity` outside the seal, drops `format_version`/`key_version`); `onboarding_service._buildAndPersistGenesis` now generates the device identity secret, encrypts the seed under the per-user PDK salt, encrypts the identity secret under MK, and persists the **full sealed map** (incl. `date` + nested `identity`) in `data_enc`; `phpsec_format.dart` comment + `blockToMap` date fallback fixed. 54/54 GREEN; full suite `+2248 ~4`; `flutter analyze` 0 errors.

## Resolution

Fixed (2026-12-14, option (c)). The genesis seal input and the stored `data_enc` now
agree: `_buildAndPersistGenesis` persists the full canonical sealed map (including
`date` and the nested `identity`), and the divergent `chain.dart buildGenesisBlock`
constructor is now the single canonical source. `blockToMap` recovers `date` for
legacy entries-only `data_enc` via the `createdAt` fallback. Backward-compat read
paths (D9) preserved for legacy flat-identity ledgers.
