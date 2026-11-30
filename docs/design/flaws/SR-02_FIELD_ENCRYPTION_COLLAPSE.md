# SR-02 — Per-Field Encryption Collapses to a Single Boolean

> **Status:** 🟠 OPEN (unresolved)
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

_(to be filled during remediation)_

## Resolution

_(to be filled when resolved)_
