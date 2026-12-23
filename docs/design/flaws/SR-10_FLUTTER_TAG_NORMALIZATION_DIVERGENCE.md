# SR-10 — Flutter Tag Normalization Diverges from Python

> **Status:** ✅ RESOLVED (2026-12, 4-phase TDD)
> **Severity:** 🟡 Medium
> **Category:** `compat` · `parity` · `field-encryption`
> **Confirmed:** 2026-12-15 (discovered during SR-02 Phase 2 test definition)
> **Source:** Cross-client source comparison (Python `domain/staging/local_cache.py` vs Flutter `lib/data/sync/sync_service.dart` + `lib/data/ledger/engine.dart`)

## Summary

Python normalizes the `tags` array at the capture/staging layer
(`_normalize_tags`: lowercase → strip → dedup → sort), so the `tags_enc`
ciphertext and the entry hash are computed over a normalized, sorted array.
Flutter's row-level capture path stores `tags` verbatim and encrypts it
unsorted, so the same logical activity produces **different `tags_enc`
ciphertext and a different entry hash** in Flutter than in Python.

This is **not** the SR-02 field-selection collapse (which field gets
encrypted). It is a separate tag-array ordering/normalization parity gap.

## What breaks

- **Entry hash divergence:** `computeEntryHash` → `jsonSortIndent2` sorts map
  **keys** but not list **values**, so tag order affects the hash. The same
  activity committed via Python (sorted tags) vs Flutter (verbatim tags) yields
  different entry hashes → block seal divergence.
- **`tags_enc` ciphertext divergence:** Python encrypts `json.dumps(sorted_tags)`,
  Flutter encrypts `jsonEncode(verbatim_tags)`. Cross-client re-encryption
  comparison and ciphertext equality break.
- **`content_hash` is unaffected** — `computeContentHash` → `_buildCanonicalMap`
  → `_sortListValues` sorts list values, so the content hash is already
  order-independent for tags.

## Where documented

- `domain/staging/local_cache.py:1181` — `_normalize_tags` (lowercase, strip,
  dedup, remove empties, sort); applied at capture (lines 716, 815) and read
  (line 892).
- `phpoc-flutter/lib/data/sync/sync_service.dart` — `capture()` /
  `_buildActivityData()` store `tags` verbatim (no normalization).
- `phpoc-flutter/lib/data/ledger/engine.dart:456–458` — the comment reads
  "Always encrypt tags (as sorted JSON array)" but the code is
  `jsonEncode(tags)` with **no** `.sort()`, so the ciphertext is over the
  unsorted array.
- Web (unverified this session): `entry_dto.js` encrypts `JSON.stringify(flags.tags || [])`
  with no sort at encryption; capture-time normalization not yet checked.

## Required to fix

- Normalize tags in the Flutter row-level capture path to match Python
  `_normalize_tags` exactly (byte-identity requires **full** normalization —
  lowercase/strip/dedup/sort — not sort-only), or converge all clients on a
  single documented tag-normalization contract in PHPSPEC.
- Re-check Web's capture-time tag handling for the same divergence.

## Estimated effort

Small–Medium — touches the Flutter capture path (and possibly Web) plus a
cross-client decision on the normalization contract.

## Dependencies

- None. Related to SR-02 (discovered during its Phase 2 test definition; kept
  out of SR-02 scope by decision).

## Exploration log

- 2026-12: 4-phase TDD (`docs/planning/flutter/SR10_SR11_PARITY_PHASE1.md`).
  Web verified already compliant (`local_cache.js _normalizeTags`); Flutter was
  the only divergent client.

## Resolution

✅ **RESOLVED (2026-12).** Converged Flutter on the existing Python/Web contract
(PHPSPEC already documents `tags` as a "sorted list of lowercase, deduplicated
tags"). Added `normalizeTags()` to `lib/data/ledger/helpers.dart` (byte-identical
to Python `_normalize_tags` + Web `_normalizeTags`); wired into `sync_service.dart`
`capture()`/`modify()` (via `_buildActivityData`) and `engine.dart` `_prepareEntries`
(defense-in-depth for migrated/legacy rows). 18 new tests + 2 migrated ledger tests.
