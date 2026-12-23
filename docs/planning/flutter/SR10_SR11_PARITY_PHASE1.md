# SR-10 + SR-11 — Tag Normalization & Scope-Key Leak (Phase 1)

> **Plan:** `docs/design/flaws/SR-10_FLUTTER_TAG_NORMALIZATION_DIVERGENCE.md` + `SR-11_ENCRYPTED_FIELDS_WIRE_FORMAT_DIVERGENCE.md`
> **Purpose:** Blueprint of all needed test assertions before writing any test code.
> **Status:** 🔜 Phase 1 (test exploration)
> **Next Phase:** Phase 2 (RED: test definition)

## Decisions (resolved before blueprint)

- **SR-10** → converge Flutter on Python's `_normalize_tags` contract (lowercase → strip → dedup → remove-empties → sort), byte-identical to Python `domain/staging/local_cache.py:1181` and Web `phpoc-web/src/sync/local_cache.js:1101`.
- **SR-11** → **Option 3**: remove the `encrypted_fields` leak from the canonical staging form; keep the per-field scope as **Flutter-local, out-of-band** metadata (exactly like `has_encrypted_fields` already is). Python/Web are unchanged (they never carried the key).
- **Follow-up (logged in BACKLOG):** proper cross-client per-field encryption (SR-11 Option 1 — extend Python + Web to carry + honor `encrypted_fields`).

## Architecture Overview

Flutter is the only divergent client on both findings.

**SR-10 — tags.** Python and Web normalize tags at capture and read; Flutter stores them verbatim.
Fix = add a `normalizeTags` helper and apply it in the row-level capture/modify path + at
commit-encryption (defense-in-depth for migrated/legacy rows).

**SR-11 — scope key leak.** The canonical staging `activity` map is a **pinned 15-key** contract
(title … block_index, `STAGING_CHANGE_DETECTION_DESIGN.md` §4.1) fed byte-identically into
`compute_staging_hash` by all three clients. Neither `has_encrypted_fields` nor `encrypted_fields`
is in that map today in Python/Web (grep over `domain/staging/row_merge.py` → zero matches).
Flutter's SR-02 fix leaked `encrypted_fields` into it in two places:

1. `lib/data/sync/staging_hash.dart` `dtoToCanonicalRow()` — emits `encrypted_fields` into the
   canonical `activity` map (locked by SR-02 test B7).
2. `lib/data/sync/sync_service.dart` `_buildActivityData()` / `modify()` — write
   `has_encrypted_fields` + `encrypted_fields` into the **local `activity` blob**, which
   `_rowToCanonical()` then hashes **verbatim** (`_computeStagingHash()`).

Fix = stop serializing scope into any canonical/hash-relevant form; scope lives **only** as
top-level row fields (out-of-band, read by `engine.dart` `_normalizeEntries`/`_prepareEntries`).

## Test Groups

### Group A: `normalizeTags` pure helper — 8 tests
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| A1 | `normalizeTags(null)` / `normalizeTags([])` → `[]` | Empty/null safety | Match Python `if not tags: return []` |
| A2 | `["Work","WORK","work"]` → `["work"]` | Lowercase | Python `.lower()` |
| A3 | `["  Gym  ","Gym"]` → `["gym"]` | Strip whitespace | Python `.strip()` |
| A4 | `["work","Work","work"]` → `["work"]` | Dedup (case-insensitive) | Python `seen` set on cleaned value |
| A5 | `["", "  ", "work"]` → `["work"]` | Remove empties | Python `if clean` guard |
| A6 | `["z","a","m"]` → `["a","m","z"]` | Sort ascending | Python `result.sort()` |
| A7 | `["  B ","a","A","b",""]` → `["a","b"]` | Combined full pipeline | The full normalize = lowercase+strip+dedup+sort |
| A8 | Golden vector: `["Running"," reading ","Running","Gym","  "]` → `["gym","reading","running"]` | Byte-parity vs Python | Exact-match against Python `_normalize_tags` output |

### Group B: `capture()` normalizes tags — 4 tests
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| B1 | Capture with mixed tags → stored row top-level `tags` normalized | Top-level field parity | `capture()` writes `'tags'` at row top-level |
| B2 | Capture with mixed tags → `activity` blob `tags` normalized | Blob parity | `_buildActivityData` writes `'tags'` into the blob |
| B3 | Capture with `tags: null` → stored tags `[]` | Null safety | `capture()` default `tags ?? []` |
| B4 | Capture with only-empty/whitespace tags → `[]` | Empty-collapse | Empties removed, not kept |

### Group C: `modify()` normalizes tags — 2 tests
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| C1 | `modify(..., {'tags': ["B","a","B"]})` → stored normalized | Modify-path parity | `modify()` merges fields into the blob + top-level |
| C2 | `modify()` with non-tags field leaves existing tags untouched | No over-normalization regression | Scope the change to the `tags` field only |

### Group D: commit encrypts normalized tags — 2 tests
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| D1 | Commit an entry whose tags were captured normalized → `tags_enc` decrypts to a **sorted** JSON array | Ciphertext parity | `_prepareEntries` `jsonEncode(tags)` must be over sorted tags |
| D2 | Commit an entry with **verbatim/legacy** tags (bypassing capture) → `tags_enc` decrypts to a **normalized+sorted** array | Defense-in-depth | Mirrors Python read-path normalization (line 892); covers migrated rows |

### Group E: cross-client tag parity — 2 tests
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| E1 | Flutter `normalizeTags` output == Python `_normalize_tags` output for a shared fixture list | Byte-identity | The SR-10 contract is cross-client byte-identity |
| E2 | Flutter `tags_enc` ciphertext == canonical Python ciphertext for the same normalized tags (fixture) | Ciphertext parity | Same plaintext + same MK → same ciphertext |

### Group F: canonical `activity` map carries no scope keys — 4 tests
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| F1 | `dtoToCanonicalRow(dto)` where `dto` has `encrypted_fields` → canonical `activity` has **no** `encrypted_fields` key | Remove the parity-bridge leak | The SR-02 B7 assertion is inverted |
| F2 | `dtoToCanonicalRow(dto)` where `dto` has `has_encrypted_fields` → canonical `activity` has **no** `has_encrypted_fields` key | `has_encrypted_fields` stays out-of-band | Matches Python/Web (neither key present) |
| F3 | Canonical `activity` key set is **exactly** the pinned 15 keys (no extras) | Contract closure | Prevents future key drift into the hash |
| F4 | `dtoToCanonicalRow` output for a scoped row is byte-identical to a Python-canonical fixture | Cross-client hash input parity | The scoped row's `activity` string must equal Python's |

### Group G: staging hash parity restored — 2 tests
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| G1 | Two identical rows differing only in `encrypted_fields` hash identically | Scope excluded from hash | The whole point of Option 3 |
| G2 | Flutter `computeStagingHash` over a scoped row == Python/Web golden digest (fixture) | P0 parity gate | Re-lock byte-identical hash after leak removal |

### Group H: scope stays out-of-band (local) — 4 tests
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| H1 | `capture(encryptFields: {'title'})` → row top-level `encrypted_fields` == `['title']` | Scope preserved for commit | Commit reads scope from top-level (`_normalizeEntries`) |
| H2 | `capture(encryptFields: {'title'})` → `activity` blob has **no** `encrypted_fields`/`has_encrypted_fields` | Blob stays clean | The `_buildActivityData` leak is removed |
| H3 | `commit()` still encrypts the right fields when scope is top-level-only | No behavior regression | Scope must still reach `_prepareEntries` |
| H4 | `capture()` with empty `encryptFields` → no scope keys anywhere | Empty-scope clearing | `_applyEncryptionScope` clears both keys |

### Group I: `modify()` keeps scope out-of-band — 2 tests
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| I1 | `modify(encryptFields: {'comment'})` → top-level scope updated, `activity` blob clean | Modify-path leak removed | `modify()` currently writes scope into the blob too |
| I2 | `modify(encryptFields: {})` → both scope keys cleared from top-level | Empty clears (SR-02 D2) | Preserve the "empty clears" contract |

## Summary

- **Total assertions: 30** (SR-10 = 18, SR-11 = 12) + 1 flipped regression (SR-02 B7).
- **New test files (Phase 2):**
  - `phpoc-flutter/test/data/sync/sr10_tag_normalization_test.dart` (18 — Groups A–E, compile-RED on missing `normalizeTags`)
  - `phpoc-flutter/test/data/sync/sr11_scope_leak_test.dart` (12 — Groups F–I; 7 RED / 5 GREEN guards)
- **Modified test file (Phase 2):** `phpoc-flutter/test/data/sync/sr02_per_field_encryption_test.dart` (B7 — inverted: scope must NOT reach the canonical `activity` map).
- **Production files (Phase 3):** `lib/data/ledger/helpers.dart` (`normalizeTags`), `lib/data/sync/sync_service.dart` (`_buildActivityData`/`capture`/`modify`), `lib/data/ledger/engine.dart` (`_prepareEntries` tags normalize), `lib/data/sync/staging_hash.dart` (`dtoToCanonicalRow` drop `encrypted_fields`).

## Discovered adjacent issue (separate follow-up — NOT this task)

While tracing SR-11 I found that Flutter's **runtime** staging hash path
(`_computeStagingHash` → `_rowToCanonical` → verbatim stored `activity`) hashes a
**non-canonical** blob: `_buildActivityData` emits keys in a different order than the pinned
15-key list and omits `media`/`entry_id`/`metadata`/`block_index`. The P0 parity vectors only
exercise `dtoToCanonicalRow`, so this runtime divergence (present since ADR-034 P2, `fb48737`)
is not covered by the golden-byte gate. It is a **distinct root cause** from the SR-11 scope-key
leak and should be logged/fixed separately — otherwise runtime staging-hash parity remains
incomplete for *all* rows, not just scoped ones.
