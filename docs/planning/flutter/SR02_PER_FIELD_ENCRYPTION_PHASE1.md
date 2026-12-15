# SR-02 Flutter Per-Field Encryption — Phase 1 Blueprint

**Flaw:** `docs/design/flaws/SR-02_FIELD_ENCRYPTION_COLLAPSE.md` — Flutter collapses the per-field
`Set<String>` encryption selection into a single `has_encrypted_fields` boolean, so any single field
selection encrypts *all* of title/tags/comment (+ duration). Web (P6) and CLI (P7) already ship true
per-field encryption; this brings Flutter to parity.

**Status:** 🔜 Phase 1 (test exploration / blueprint).

## Root cause (verified in source)

1. `sync_screen.dart` builds a `Set<String> encryptFields` (title/tags/comment) and passes it to
   `sync.modify(...)` / `capture(...)`.
2. `sync_service.dart` `_buildActivityData()` reduces `encryptFields.isNotEmpty` to a single
   `has_encrypted_fields: true` in the activity map and **drops the actual field set** — the per-field
   scope never reaches staging or commit.
3. `engine.dart` `_prepareEntries()` reads only `has_encrypted_fields` and, when true, encrypts
   `title` (always), `tags` (always), `comment` (if non-empty), and `duration` (if non-zero).
4. The decrypt path (`_decryptPerField`) is **already per-field** and independently handles
   `title_enc`/`tags_enc`/`comment_enc`/`duration_enc`, so only the **capture + commit (encrypt) side**
   needs the fix.

## Scope

**In scope (SR-02 collapse fix):**

- Preserve the per-field `Set<String>` through capture → staging → commit.
- `_prepareEntries()` encrypts **only** the selected opt-in fields.
- Backward-compat read of legacy `has_encrypted_fields` (all-encrypt) staging + committed entries.

**Out of scope (already correct / separate flaws):**

- Structural always-encrypted fields (`startTime_enc`, `endTime_enc`, `pauses_enc`,
  `metadata_enc`) — already auto-encrypted by the engine, unchanged.
- `_decryptPerField` read path — already per-field (regression-only tests).
- Display `[encrypted]` / reveal / blind-index — already per-field driven (regression-only).
- Re-key (C-2) and staging plaintext-at-rest policy (I-03) — separate flaws.

## Design decisions

- **D1 — Encryptable (opt-in) field set:** `title`, `tags`, `comment`, `duration` — matches Web/CLI
  P6/P7. Structural fields stay out of the opt-in scope.
- **D2 — Wire/staging persistence:** the per-field scope is recorded as `encrypted_fields` (a sorted
  `List<String>` of the selected field names) in the activity map / staging extra data, **alongside**
  the existing `has_encrypted_fields` boolean (kept for backward-compat consumers: merge, index,
  display, cross-client readers).
- **D3 — Legacy default (no scope recorded):** if `has_encrypted_fields == true` and no
  `encrypted_fields` list is present, the scope defaults to `{title, tags, comment}` (the legacy
  all-encrypt behavior, minus the duration side-effect — see D5). Pre-fix uncommitted staging is not
  silently decrypted.
- **D4 — `duration` becomes opt-in:** today the engine encrypts `duration` whenever *any* field is
  selected. After the fix `duration` is encrypted **only when `'duration'` is in the scope** (Web/CLI
  parity). The Flutter UI currently exposes only 3 checkboxes (title/tags/comment), so `duration`
  stays plaintext-by-default until a 4th checkbox is added — flagged as a follow-up UI task, not part
  of this collapse fix. Committed `duration_enc` entries are unaffected (dual-read).
- **D5 — Hash invariants (Flutter AGENTS, do not break):** `content_hash` is **plaintext-bound**
  (computed from canonical plaintext with `_enc` suffix KEPT, via `computeContentHash`) — therefore
  invariant under which fields are encrypted. Entry `hash` is **ciphertext-bound** (computed over the
  committed `data` including `_enc` ciphertext) and recomputed per-commit. Neither changes shape.
- **D6 — No migration of committed blocks:** committed `has_encrypted_fields=true` all-encrypted
  entries stay as-is; the per-field decrypt path already reads them. Dual read (`*_enc` first,
  plaintext fallback) already satisfies the immutability constraint.

## Source-file impact map

| File | Change |
|---|---|
| `lib/data/sync/sync_service.dart` | `_buildActivityData()` + `capture()`/`modify()` persist `encrypted_fields` (sorted list) instead of only the boolean; thread the `Set<String>` through. |
| `lib/data/sync/local_cache.dart` | Legacy staging path: record/read `encrypted_fields` consistently with the row-level store (already has partial `shouldEncrypt`). |
| `lib/data/sync/staging_store.dart` (as needed) | Pass through `encrypted_fields` in extra data; no new column (kept in activity JSON / extra_json). |
| `lib/data/ledger/engine.dart` | `_prepareEntries()` reads `encrypted_fields` scope (defaulting per D3) and encrypts only selected fields; keep `has_encrypted_fields` boolean write. |
| `lib/data/ledger/merge.dart` | Regression only — `_buildIndex` skip behavior unchanged (driven by `has_encrypted_fields` + `title_enc`). |

## Test groups

Existing `test/data/ledger/engine_test.dart` F13/F15/G1–G6/H10 and `test/data/sync/sync_service_test.dart`
encode the **collapse** behavior; they migrate to the per-field scope (Phase 2) and are the regression
anchor. New assertions below are additive.

### Group A — Capture: per-field scope preserved (9)

- **A1** `_buildActivityData({encryptFields: {'comment'}})` records `encrypted_fields == ['comment']`
  and does **not** drop it to a bare boolean.
- **A2** `capture(...)` with `encryptFields={'comment'}` produces a staging row whose encryption scope
  is exactly `{comment}` (title/tags untouched).
- **A3** `capture(...)` with `encryptFields={}` records no scope and `has_encrypted_fields == false`.
- **A4** `capture(...)` with `encryptFields={'title','tags','comment'}` records scope = all three.
- **A5** `has_encrypted_fields` is still written as `true` iff the scope is non-empty (backward-compat
  boolean preserved for merge/index/display).
- **A6** structural fields (`start_epoch`/`end_epoch`/`pauses`) never appear in `encrypted_fields`
  (they are always-encrypted outside the opt-in scope).
- **A7** `modify(id, fields, encryptFields: {'comment'})` **adds** encryption to a previously-plaintext
  `comment` without changing title/tags encryption state.
- **A8** `modify(id, fields, encryptFields: {})` **removes** encryption (scope cleared) from a
  previously-encrypted field.
- **A9** `capture(...)` with `encryptFields={'title'}` records scope `{'title'}` **without** implying
  `duration` (duration is opt-in per D4).

### Group B — Staging storage: scope round-trips (7)

- **B1** a staging row written with scope `{title, comment}` reads back with the same
  `encrypted_fields` list (survives store round-trip).
- **B2** partial scope `{title, comment}` (tags plaintext) survives a full write → read-back.
- **B3** a legacy row with `has_encrypted_fields=true` and **no** `encrypted_fields` defaults to scope
  `{title, tags, comment}` (D3), so pre-fix uncommitted staging is not silently decrypted.
- **B4** legacy `local_cache.dart` partial `shouldEncrypt(field)` path still behaves (regression —
  already partial per-field).
- **B5** empty-scope staging commits with **no** opt-in `_enc` fields (plaintext title/tags/comment/
  duration).
- **B6** `comment`'s encryption scope is recorded even though comment flows via the `activity` blob
  (not row-level fields).
- **B7** `computeStagingHash` stays byte-stable: `encrypted_fields` is added in a canonical sorted-key
  position and does not regress ADR-034 P0 parity (flag as risk if the key order must be pinned).

### Group C — Engine commit: `_prepareEntries` encrypts only selected fields (11)

- **C1** scope `{title}` → `title_enc` written; `tags`/`comment`/`duration` remain plaintext.
- **C2** scope `{tags}` → `tags_enc` written as the encrypted **sorted JSON array**; title plaintext.
- **C3** scope `{comment}` → `comment_enc` written only when comment non-empty; title/tags plaintext.
- **C4** scope `{duration}` → `duration_enc` written only when duration non-zero; others plaintext.
- **C5** scope `{title,tags,comment}` → all three encrypted (legacy all-encrypt behavior preserved).
- **C6** empty scope → **no** opt-in `_enc` fields (plaintext commit).
- **C7** `has_encrypted_fields` is written `true` iff scope non-empty (committed wire data).
- **C8** structural fields (`startTime_enc`/`endTime_enc`/`pauses_enc`/`metadata_enc`) still encrypted
  regardless of scope (regression).
- **C9** `content_hash` is invariant: same plaintext yields the same `content_hash` whether the title
  is committed as `title` (plaintext) or `title_enc` (encrypted).
- **C10** entry `hash` is ciphertext-bound and recomputed over the committed `data`; a
  per-field-encrypted block still verifies (`verifyContentHash` + entry-hash check pass).
- **C11** empty title with `title` in scope still encrypts (preserves the F15 encrypt-empty contract).

### Group D — Decrypt/read path: `_decryptPerField` + revert (regression, 6)

- **D1** `title_enc` → `title`.
- **D2** `tags_enc` → sorted JSON array.
- **D3** `comment_enc` → `comment`.
- **D4** `duration_enc` → `int`.
- **D5** plaintext fallback when the `_enc` variant is absent (dual read).
- **D6** corrupt/garbage ciphertext degrades gracefully (no crash; fallback value retained).

### Group E — Cross-client parity (wire format, 7)

- **E1** committed `title_enc` is the canonical ciphertext envelope (salt + nonce + tag, hex) matching
  Web/CLI.
- **E2** `tags_enc` encrypts the sorted JSON array (matches Web/CLI).
- **E3** `duration_enc` encrypts the stringified `int`.
- **E4** `content_hash` for a per-field-encrypted entry matches the Python/Web golden (canonical
  plaintext, `_enc` suffix KEPT).
- **E5** a per-field-encrypted Flutter block verifies in the cross-client hermetic harness
  (`c2_cross_client_verify_test.dart`).
- **E6** legacy `has_encrypted_fields=true` all-encrypted entries still decrypt + verify (backward
  compat).
- **E7** `has_encrypted_fields` remains present in the committed wire data (parity with Web/CLI).

### Group F — Display `[encrypted]` + blind index (regression, 6)

- **F1** encrypted title shows `[encrypted]` when locked (existing display path).
- **F2** per-field granularity: only encrypted fields hidden; plaintext siblings visible.
- **F3** partial-encryption display (title hidden, tags/comment visible).
- **F4** reveal decrypts the selected fields.
- **F5** blind index skips entries with `title_enc` and no plaintext title (existing G6).
- **F6** merge `_buildIndex` continues to skip `has_encrypted_fields && title_enc` entries (regression).

**Total: 46 assertions.**

## Open decisions / risks

1. **B7 staging-hash key order** — `encrypted_fields` must be inserted into the canonical `activity`
   map at the pinned position without changing `computeStagingHash` output. Confirm the exact key slot
   (likely after `comment` / before `media`) against `staging_hash.dart` before Phase 2.
2. **Duration UI checkbox** — out of scope for the collapse fix; `duration` becomes opt-in at the data
   layer now (D4) so a future checkbox works without further engine changes.
3. **Legacy scope default (D3)** — confirm `{title,tags,comment}` (excluding duration) is the desired
   legacy default; if duration must also be preserved for old uncommitted staging, D3 becomes
   `{title,tags,comment,duration}`. Flag for user confirmation at Phase 2.
