# SR-11 — `encrypted_fields` Is a Flutter-Only Wire-Format Key

> **Status:** ✅ RESOLVED (2026-12, Option 3)
> **Severity:** 🟡 Medium
> **Category:** `wire-format` · `cross-client-parity` · `staging-hash`
> **Confirmed:** 2026-12-15 (introduced by SR-02 Phase 3 GREEN)
> **Source:** SR-02 remediation — the per-field scope serialization has no Python/Web counterpart.

## Summary

SR-02 (per-field encryption collapse) was fixed in Flutter by persisting the
selected field set as a sorted `encrypted_fields` `List<String>` in the staging
activity blob, alongside the existing `has_encrypted_fields` boolean. That key
has **no counterpart in Python or Web**:

- Python: per-field encryption exists only on the legacy **blob** capture path
  (`domain/staging/local_cache.py _apply_entry_encryption` with
  `encrypt_title`/`encrypt_tags`/`encrypt_comment`/`encrypt_duration` flags), and
  the result is stored as `_enc` fields — there is **no `encrypted_fields` list**.
- Python row-level path (`_append_row` / `row_merge.dtoToCanonicalRow`) and Web
  (`entry_dto.js`, `local_cache.js`) use **only** `has_encrypted_fields`.
- Flutter `lib/data/sync/staging_hash.dart dtoToCanonicalRow` now emits
  `encrypted_fields` into the canonical `activity` map when present.

## What breaks

- **Staging-hash parity (P0):** the canonical `activity` string for a scoped row
  now contains `encrypted_fields` on Flutter but not on Python/Web, so the
  key-independent staging hash can diverge for the same logical staging state.
- **Scope loss on cross-client round-trip:** Python's `dtoToCanonicalRow` builds
  the activity map from a fixed key list that does **not** include
  `encrypted_fields`, so a Flutter-authored scoped row that passes through
  Python's write path silently drops its per-field scope.

## Options (needs decision)

1. **Extend Python + Web** to carry `encrypted_fields` and honor per-field scope
   at commit (largest change; makes the scope a real cross-client contract).
2. **Represent scope without a new key** — e.g. match Python's blob-path
   capture-time `_enc` (encrypt selected fields at capture, store plaintext only
   for unselected), so the committed form is the single source of truth and no
   scope list is serialized.
3. **Accept as a documented asymmetry** — Flutter-only per-field scope; Python/Web
   keep the all-or-nothing `has_encrypted_fields` collapse until they adopt the
   same feature (and the staging-hash divergence for scoped rows is documented).

## Where documented

- `phpoc-flutter/lib/data/sync/sync_service.dart` — `_buildActivityData()` /
  `capture()` / `modify()` emit `encrypted_fields`.
- `phpoc-flutter/lib/data/sync/staging_hash.dart` — `dtoToCanonicalRow()` carries
  the scope (B7 test).
- `phpoc-flutter/lib/data/ledger/engine.dart` — `_prepareEntries()` reads and then
  strips `encrypted_fields` (staging-only).
- Python `domain/staging/row_merge.py` / `domain/staging/local_cache.py`, Web
  `phpoc-web/src/sync/entry_dto.js` / `local_cache.js` — no `encrypted_fields`.

## Estimated effort

Low (option 3) to High (option 1) — depends on the chosen cross-client strategy.

## Exploration log

- 2026-12-15: discovered during SR-02 Phase 3 implementation; scope serialized as
  a Flutter-only key to satisfy the locked Phase 2 tests (D1–D4, B7).
- 2026-12: 4-phase TDD (`docs/planning/flutter/SR10_SR11_PARITY_PHASE1.md`) —
  Option 3 chosen (remove the leak, accept scope asymmetry).

## Resolution

✅ **RESOLVED (2026-12, Option 3).** Removed the Flutter-only leak; the per-field
scope stays out-of-band (top-level row field, like `has_encrypted_fields` already
was). `staging_hash.dart dtoToCanonicalRow()` no longer emits `encrypted_fields`
into the canonical `activity` map (restores the pinned 15-key form + P0 staging-hash
parity); `_buildActivityData()`/`modify()` no longer write scope keys into the
`activity` blob. SR-02 B7 inverted; 12 new tests incl. a Python-computed golden
hash (`aaa9f5bf…`). **Follow-up logged in BACKLOG:** proper cross-client per-field
encryption (Option 1 — extend Python + Web to carry + honor `encrypted_fields`).
