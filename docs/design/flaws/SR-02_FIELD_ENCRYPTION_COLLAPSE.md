# SR-02 — Per-Field Encryption Collapses to a Single Boolean

> **Status:** 🟡 PARTIALLY RESOLVED (Phase 4 REFACTOR complete; plaintext-at-rest + SR-11 open)
> **Severity:** 🟠 High
> **Category:** `privacy` · `field-encryption`
> **Confirmed:** 2026-11-16 (source-level review against codebase)
> **Source:** External LLM security/compatibility review, confirmed (corrected wording)

## Summary

Flutter's UI lets the user choose which fields are encrypted, but that selection
is collapsed into a single `has_encrypted_fields` boolean. Selecting **any one**
field encrypts **all of** `title`, `tags`, and `comment` at commit time, while
the local staging store persists the plaintext regardless.

## What breaks

- Per-field intent is not honored: encrypting one field silently encrypts all
  three, so users cannot scope encryption to (e.g.) only `comment`.
- Selected values remain in **plaintext at rest in local staging** until commit,
  so the privacy control does not protect data during the capture→commit window.

## Where documented

- `phpoc-flutter/lib/data/sync/sync_service.dart` (~line 152):
  `'has_encrypted_fields': encryptFields.isNotEmpty` — the `Set<String>` of
  selected field names is discarded and reduced to one boolean.
- `phpoc-flutter/lib/data/sync/sync_service.dart` — `_buildActivityData()` stores
  `title` / `tags` / `comment` in plaintext inside the `activity` JSON and sets
  `has_encrypted_fields` true if any field was selected.
- `phpoc-flutter/lib/data/ledger/engine.dart` (~449–470) — `_prepareEntries()`
  encrypts `title` always, `tags` always, `comment` if non-empty, `duration` if
  non-zero, whenever the flag is true.
- `phpoc-flutter/lib/data/sync/staging_store.dart` — persists the `activity` JSON
  string in the SQLite `activity` column; top-level `title` / `tags` / `comment`
  land in `extra_json` (plaintext).

## Required to fix

- Preserve the individual field-selection set (`Set<String> encryptFields`)
  through staging → sync → commit, and encrypt only the selected fields at commit.
- Either encrypt staging rows at rest (see SR-02's plaintext-at-rest gap, which
  overlaps the Python I-03 staging-encryption issue) or document the
  "all-fields-once-committed" policy explicitly in the UI and spec.

## Estimated effort

Medium — touches the capture DTO, staging store schema, sync transport, and
`LedgerEngine._prepareEntries`; requires a migration for existing staging rows.

## Dependencies

- Overlaps `I-03` (staging at-rest encryption, resolved only on Python CLI).

## Exploration log

- **Phase 1 (blueprint):** `docs/planning/flutter/SR02_PER_FIELD_ENCRYPTION_PHASE1.md` — locked D1–D6 (opt-in set `{title,tags,comment,duration}`; scope as sorted `encrypted_fields` `List<String>` alongside `has_encrypted_fields`; legacy `has_encrypted_fields==true` with no scope → `{title,tags,comment}` NO duration; duration opt-in only; structural fields never in scope).
- **Phase 2 (RED):** 45 tests across `phpoc-flutter/test/data/ledger/sr02_per_field_encryption_test.dart` (C1–C11, D1–D6, E1–E7, F5–F6) + `phpoc-flutter/test/data/sync/sr02_per_field_encryption_test.dart` (A1–A9, B1–B3, B5–B7, F1–F4); `engine_test.dart` legacy tests migrated to explicit `encrypted_fields`. 16 RED / 29 green.
- **Phase 3 (GREEN):** implemented — `sync_service.dart` `_buildActivityData`/`capture`/`modify` persist the sorted scope; `engine.dart` `_normalizeEntries` extracts it and `_prepareEntries` encrypts only selected fields (strips `encrypted_fields` as staging-only); `staging_hash.dart` `dtoToCanonicalRow` carries the scope. All 45 GREEN; full suite `+2361 ~4`.
- **Phase 4 (REFACTOR):** extracted `_applyEncryptionScope`/`_sortedEncryptedFields` (sync_service.dart, dedups 4 inline `encryptFields.toList()..sort()` + the set/remove block in `modify`), `_resolveEncryptionScope` (engine.dart, the D3 legacy-default logic), and `_sortedScope` (staging_hash.dart). All 45 GREEN; full suite `+2361 ~4`; `flutter analyze` 0 issues.
- **Tag normalization:** excluded from SR-02 by decision → filed as `SR-10_FLUTTER_TAG_NORMALIZATION_DIVERGENCE.md`.
- **Wire-format divergence:** the `encrypted_fields` key has no Python/Web counterpart → filed as `SR-11_ENCRYPTED_FIELDS_WIRE_FORMAT_DIVERGENCE.md`.

## Resolution

**Partially resolved (4-phase TDD complete, 2026-12-15).** Per-field selection is now
honored end-to-end in Flutter. Remaining:
- The **plaintext-at-rest** gap (selected fields remain plaintext in local
  staging until commit) is unchanged and overlaps I-03 (staging on-disk
  encryption).
- Cross-client scope representation (SR-11) is an open decision.

_(final closure when SR-11 + the plaintext-at-rest gap are settled)_
