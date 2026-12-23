# PHPOC Backlog — Active Issue Queue

> **Last updated:** 2026-12-22
> **Sources:** `docs/design/flaws/ISSUES_TO_ADDRESS.md` (17 I-issues + 8 SR findings),
> `docs/design/flaws/PHPSPEC-Design_Flaws.md` (13 flaws + 4 observations).
> This document is the single active queue; `ISSUES_TO_ADDRESS.md` remains the detailed index + lifecycle home for the SR findings.
>
> **Severity tiers** (from flaw documents): 🔴 Critical — 🟠 High — 🟡 Medium — 🟢 Low
>
> **Rule:** Every item here has a concrete next action. No "someday" items.
> Phases are ordered — each phase unblocks the next.
> Within each phase, items are ordered by severity (Critical → High → Medium → Low).

---

## 🔴 Security & Compatibility Review findings (SR-01…SR-11) — 2026-11-16

Confirmed by source-level review against the codebase (external LLM review, independently confirmed). Lifecycle docs: `docs/design/flaws/SR-*.md`; index + recommended attack order: `docs/design/flaws/ISSUES_TO_ADDRESS.md`.

| ID | Sev | Finding | Effort | Blocked by |
|----|-----|---------|--------|------------|
| SR-01 | ✅ Fixed | Auth-tag failure falls through to unauthenticated decryption (all three `decrypt()` impls) | Low–Med | — |
| SR-02 | 🟡 Partially fixed | Per-field encryption collapses to a single boolean (Flutter); selected fields stay plaintext in staging until commit | Med | — (4-phase TDD done; plaintext-at-rest → I-03 + scope → SR-11 open) |
| SR-03 | 🟠 High | Web persists raw recovery seed in IndexedDB (`phpoc_seed`) + debug `console.log` | Med | — (was SR-04, now fixed) |
| SR-04 | ✅ Fixed | PDK salt diverges (Python per-user vs Web/Flutter fixed `"session-salt"`); Web/Python/docs + Flutter crypto primitive AND Flutter auth/rekey/vault wiring (Group D) converged on the per-user salt | Med | — |
| SR-05 | ✅ Fixed | Remote staging writes lack atomic CAS (`If-Match` not honored/absent from CORS) → now atomic: `handlePut` honors `If-Match`/`If-None-Match` (→412); cookie `seq` + row `updated_at` guards use `onlyIf.etagMatches` (→409 on race) | Med | — | ✅ 4-phase TDD complete (2026-12-17): 33 assertions GREEN (pure 7 + blob 8 + cookie 8 + row 8 + CORS 2) |
| SR-06 | 🟢 Fixed | Flutter genesis seal vs stored `data_enc` mismatch (seals `date`, stores `{seed}`) + two divergent genesis constructors | Med | — | ✅ 4-phase TDD complete (2026-12-14, handled with SR-08) |
| SR-07 | ✅ Fixed | Worker fails open when `PHPOC_API_KEY` unset → now fails closed (`503`) via `worker/src/auth.ts`; `/health` reports `authConfigured` | Low | — | ✅ **4-phase TDD complete (2026-12-17):** 30 assertions GREEN (pure 9 + hermetic router 21) |
| SR-08 | 🟢 Fixed | Genesis replacement rewires `prev_hash` without re-sealing | Low | — | ✅ 4-phase TDD complete (2026-12-14, handled with SR-06) |
| SR-09 | 🟢 Fixed | Legacy short-format decrypt key-disambiguation heuristic is non-deterministic (~4% wrong plaintext / flaky F1) | Low | — | ✅ **4-phase TDD complete (2026-12-16):** `^\d{10,13}$` plausible-epoch predicate wired into Rust Path 4 + Dart Path 3 (Python unchanged). All 30 assertions GREEN (Rust 17 / Flutter 10 / Python 3); F1 deterministic. |
| SR-10 | ✅ Fixed | Flutter tag normalization diverges from Python — row-level capture stored `tags` verbatim + `_prepareEntries` encrypted unsorted; Python normalizes (lowercase/strip/dedup/sort) at capture → `tags_enc` ciphertext + entry-hash parity gap | Low–Med | — | Flaw `SR-10_FLUTTER_TAG_NORMALIZATION_DIVERGENCE.md` · 4-phase TDD complete (2026-12) |
| SR-11 | ✅ Fixed | `encrypted_fields` scope key was Flutter-only (SR-02 serialized a sorted scope list; Python/Web use `has_encrypted_fields`) → staging-hash + scope-loss divergence on cross-client round-trips | Med | — **Option 3 (remove the leak, accept scope asymmetry)** | Flaw `SR-11_ENCRYPTED_FIELDS_WIRE_FORMAT_DIVERGENCE.md` · 4-phase TDD complete (2026-12) |

**Recommended attack order:** SR-01 → SR-04 → SR-06 → SR-03 → SR-05 → SR-07 → SR-02 → SR-08 → SR-09 → SR-11 → SR-10 (all but SR-02-plaintext-at-rest now fixed).

**Follow-up (logged 2026-12):** proper cross-client per-field encryption — SR-11 Option 1 (extend Python + Web to carry `encrypted_fields` and honor per-field scope at commit, making it a real cross-client contract). Deferred while SR-11 is resolved via Option 3 (remove the leak + accept scope asymmetry). Revisit after the cross-client ledger state-check primitive ships.

**Next action:** SR-01 ✅ fixed (2026-12-10). SR-04 ✅ fixed (2026-12-14). SR-06 + SR-08 ✅ FIXED (2026-12-14, 4-phase TDD). SR-03 ✅ fixed (2026-12-15). **SR-02 🟡 partially fixed (2026-12-15, 4-phase TDD complete — Phase 4 REFACTOR done):** per-field scope honored end-to-end in Flutter; remaining = plaintext-at-rest (overlaps I-03). **SR-09 🟢 FIXED (2026-12-16, 4-phase TDD complete):** deterministic `^\d{10,13}$` predicate replaces the `int.parse`/`parse::<i64>()` sniff. **SR-07 🟢 FIXED (2026-12-17, 4-phase TDD complete):** Worker fails closed (`503`) when `PHPOC_API_KEY` unset — auth in `worker/src/auth.ts`, `/health` reports `authConfigured`. **SR-05 ✅ FIXED (2026-12-17, 4-phase TDD complete):** staging writes now atomic — `If-Match`/`If-None-Match` → 412, cookie `seq` + row `updated_at` guards use `onlyIf.etagMatches` → 409 on race. **SR-10 ✅ FIXED (2026-12, 4-phase TDD) + SR-11 ✅ FIXED (2026-12, Option 3, 4-phase TDD):** Flutter tag normalization converges on Python; `encrypted_fields` removed from the canonical staging form. Remaining security findings: none open (SR-02 plaintext-at-rest overlaps I-03; proper cross-client per-field encryption = Option 1 follow-up above).

---

## 🎯 Ordered pair: Ledger state-check on login/unlock → Legacy code removal

**User directive (2026-12-15):** ship the **cross-client ledger state-check on login/unlock** feature first, then — **immediately after it** — remove all legacy-format support. The state-check feature is the **unblocking prerequisite**: once the remote ledger is always checked + reconciled on login/unlock, the local chain is guaranteed in-sync with remote, so a one-time current-format migration + legacy read-path removal becomes safe (anything lost can be re-pulled from remote). Single-user app — no migration window needed for staged/committed data.

### 1. Cross-client ledger state-check on login/unlock (unblocks #2)

**Plan:** `docs/planning/CROSS_CLIENT_LEDGER_STATE_CHECK_PLAN.md` (🔍 investigation) → `CROSS_CLIENT_LEDGER_STATE_CHECK_PHASE1.md` (Phase 1 blueprint, 37 assertions)
**Status:** ✅ Complete (4-phase TDD, 2026-12) — primitive + CLI `ph status`/`ph check` + Web/Flutter handoff + `auto_reconcile_ledger` toggle. Unblocks #2.

**What:** a unified, side-effect-free `checkLedgerState()` primitive (hash-index based) wired as a pre-flight on app launch / unlock / ownership-handoff (Web + Flutter) and as a `ph status`/sync-time check (CLI). Detects `none / linear_remote / linear_local / divergent / genesis_mismatch`, warns on divergence, and reconciles in the background (pull newer remote / push newer local). Closes the gap: Flutter's length-only freshness + Web's length-gated handoff both miss same-length divergence. Mechanism already exists (`compare_hash_indexes` / `ledger/hash_index.json`); only the uniform wiring is missing.

**Open questions — RESOLVED (2026-12):** (1) one shared `checkLedgerState()` primitive; (2) auto on launch/unlock/handoff (Web+Flutter) + CLI `ph status`/`ph check`; (3) warn-and-defer (merge stays explicit); (4) `auto_reconcile_ledger` default `true`; (5) remote-exists = transport+key configured → `hash_index.json` present+valid.

### 2. Remove all legacy-format support (immediately after #1)

**Status:** 🔜 Queued — blocked by #1. No blueprint yet.

**What:** delete the legacy/backward-compat code paths so the codebase supports only the current format. Read-side: `crypto_service.dart` decrypt Path 2/3 (raw `mk[:16]`, short no-tag), `helpers.dart` hash-format fallbacks (indent2/strip/no-space), `phpsec_format.dart` legacy `data_enc`, `store_adapters.dart` legacy bugs, `merge.dart`/`index_manager.dart` plaintext fallbacks, `pdk_helpers.dart` fixed-salt fallback. Write-side: the SR-02 `has_encrypted_fields` collapse branch in `engine.dart` `_prepareEntries` (do **not** add a new legacy default — SR-02 D3 should resolve to "missing scope ⇒ plaintext").

**Prerequisite (why blocked):** the state-check feature (#1) must first guarantee the local chain is always in-sync with remote so a one-time migrate-to-current-format pass is safe. The legacy branches are **not containerized** (inline fallbacks across ~10 files; no `compat/` module or format-version gate in Flutter — only the Python `compat/v0_3_0.py` shim), so removal also needs a **format-version gate** introduced first to keep the deletion surgical.

**Unblock criteria:** (1) #1 shipped; (2) user's real chain confirmed free of legacy-format blocks (or migrated once); (3) a format-version gate in place so legacy branches can be deleted, not edited.

---

## Web ↔ Flutter Parity (spec + planning docs)

**Spec:** `docs/planning/WEB_FLUTTER_PARITY_SPEC.md` (2026-08-28) — the tracked set of gaps to bring
`phpoc-web` in line with `phpoc-flutter`. Already-in-line areas (C-2 seed re-key web, ADR-030, wipe ledger,
staging sync, per-field encryption, ADR-029/029a seal) are out of scope there.

| Point | Planning doc | Status |
|-------|--------------|--------|
| P1 — Commonplace Book (missing on Web) | `COMMONPLACE_BOOK_WEB_ROADMAP.md` | 🟢 Slices 1–3 done (chain/engine/storage + Book Switcher + UI wiring, Phases 1–4); Slices 4–6 pending — Slice 6 (key-rotation extension) re-scoped by ADR-026a (hard-only, `key_version` out-of-band) |
| P2 — C-2 cross-client verification (Phase D) | `C2_CROSS_CLIENT_VERIFY_PHASE1.md` | ✅ Complete (2026-08-28) |
| P3 — Web staging "Option A" refactor | `WEB_STAGING_OPTION_A_PHASE1.md` | 🔜 Deferred |
| P4 — Web vitest harness hygiene | `WEB_VITEST_HARNESS_PHASE1.md` | ✅ Complete (2026-08-28) |

---

## 🟠 HIGH: C-2 Seed Re-Key — Web + CLI parity (cross-client seed replacement)

**Plan (roadmap):** `docs/planning/C2_SEED_REKEY_WEB_CLI_ROADMAP.md`
**Reference:** Flutter `docs/planning/flutter/SEED_REKEY_C2_PHASE1.md` (✅ 4-phase TDD COMPLETE — `rekey_service_test.dart` 28/28, Settings Group S 6/6, suite 2010/2010)
**ADR:** ADR-026 (versioned MK, amended by ADR-026a), ADR-001 (sovereign key)
**Status:** 🟡 **IN PROGRESS** — Web ✅ **COMPLETE (4-phase TDD, 2026-08-24)** (`RekeyService` 28/28 + Settings Security & Recovery UI 6/6 + `DevModeContext.rekey`); **cross-client (Phase D) ✅ COMPLETE (2026-08-28)** — hermetic Web↔Flutter matrix GREEN (18/18 each direction, 46 Flutter cross-client+re-key tests, suite 2115/0); **CLI (Phase A) ✅ 4-phase TDD COMPLETE (2026-08-29)** — `docs/planning/C2_CLI_SEED_REKEY_PHASE1.md` (34 assertions: R11/B5/M6/P6/C6; option (a-CLI) new seed + version bump via `derive_mk(new_seed,new_version)`); `renew_seed`/`mint_new_seed`/`seed_fingerprint` + `ph rekey-seed` in `main.py`; 34/34 `test_rekey_seed.py` GREEN; Phase 4 REFACTOR DRY'd the per-`_enc` loop + split `renew_seed` into phase helpers; full Python suite 2649 pass/1 skip/0 fail; transport adapter gap RESOLVED (2026-08-29, re-key remote push now via `RemoteStagingSync`/`RemoteLedgerSync` on the real `AbstractStagingTransport` contract). This is the only operation that genuinely nullifies the **pre-existing leaked seed** (git-history leak, commits `a5b124e`/`08235f8`).

**What:** Bring the C-2 **seed replacement** (mint a FRESH random seed → full re-key of vault + chain + staging + blind index + device cookie under the new Master Key → push to R2 → rotate cookie specifier) to `phpoc-web` and `phpoc-cli`. After re-key, the **old seed no longer decrypts** any data — a leaked/compromised seed is nullified.

**Gap today:** CLI `ph rotate-keys`/`--full` only bumps `key_version` under the **SAME** seed (ADR-026 rotation) — it does **NOT** replace the seed. Web has `deriveMk(seed,version)` + `generateSeed()` primitives but no `RekeyService`/UI. Flutter is the only client with true seed-replacement. *(ADR-026 soft/hard rotation superseded by ADR-026a — hard-only, `key_version` out-of-band.)*

**Phases (4-phase TDD per client, reference-mirrored):**
- **Phase A (CLI):** extend `RotateKeysCommand` with `--renew-seed` (mint new seed → `derive_mk(new_seed,new_version)` → re-key via `hard_rotate` core → rewrite seed vault/`recovery_seed_enc` under the PDK → staging+index+cookie → push R2 → cookie rotation); wire `ph rekey-seed` into `main.py` (`require_auth`-gated, two-secret confirmation, one-shot reveal). Test port R/B/M/P + CLI Group C. **✅ 4-phase TDD COMPLETE (2026-08-29):** `docs/planning/C2_CLI_SEED_REKEY_PHASE1.md` — 34 assertions (R11/B5/M6/P6/C6); `renew_seed`/`mint_new_seed`/`seed_fingerprint` + `ph rekey-seed` (34/34 `test_rekey_seed.py` GREEN); Phase 4 REFACTOR DRY'd the per-`_enc` loop (`_enc_fields`/`_decrypt_crypto_for_version`/`_prevalidate_entries_decryptable`/`_reencrypt_entry_data`) + split `renew_seed` into `_prepare_rekey`/`_rebuild_rekeyed_blocks`/`_persist_rekeyed_state`/`_push_rekeyed_state`. **Transport adapter gap RESOLVED (2026-08-29):** re-key remote push now routes through `RemoteStagingSync`/`RemoteLedgerSync` on the real `AbstractStagingTransport.push(path,data)`/`pull(path)` contract; `_RekeyTransportSpy` + P1–P6 + I6 updated.
- **Phase B (Web engine):** ✅ `src/services/rekey_service.js` mirroring Flutter `rekey()` — gate, backup, mint, per-block `_enc` re-key (`deriveMk`+re-seal via `chain.js`/ADR-029a), genesis+PDK rewrite, staging/cookie, IndexedDB persist + migration marker; push to R2; rotate cookie. Test port R/B/M/P.
- **Phase C (Web UI):** ✅ Settings **Security & Recovery** "Re-key to a new Recovery Seed", mirroring Flutter Group S (6/6). Vitest+RTL.
- **Phase D:** ✅ cross-client verify (Web↔Flutter hermetic matrix GREEN 18/18 each direction; old-seed device can't decrypt) + **live R2 E2E ✅ GREEN (2026-08-28)** (`tests/test_c2_live_r2.py` re-keys the real test ledger via WASM, old-seed nullified), spec/format doc pass (PHPSPEC §2.10), ROADMAP/WEB_ROADMAP/MAP/CHANGELOG updates. CLI↔client E2E now **un-gated by CLI Phase A (2026-08-29)**. **CLI leg started (2026-08-29):** `docs/planning/C2_CLI_CLIENT_VERIFY_PHASE1.md` — Phase 1 blueprint (48 assertions, groups A–E); 5 divergences documented (R1 CLI `key_version` bump vs Web/Flutter option (a) raw-seed; R2 raw-seed `key_version=0` test ledger vs CLI default-1 gate; R3 web verify raw-MK convention; R4 `key_version=1` raw-seed-vs-HMAC ambiguity; R5 CLI multi-version lookup starts at v=1). **Decision resolved: option (a) raw-seed re-key (ADR-032).** **Phase 2 (RED) DONE (2026-08-29):** Python 22 RED/12 guard-green, Flutter 9 RED/2 skip, live R2 skip offline. **R6 (new):** `identity_pub_key` convention — Python raw-bytes vs Web/Flutter hex-string. **Phase 3 (GREEN) DONE (2026-08-29):** option (a) raw-seed re-key implemented; hermetic matrix GREEN all 4 directions (`test_c2_cli_client_verify.py` 34/34, `test_rekey_seed.py` 34/34, Flutter `c2_cli_verify_test.dart` 9/2skip, `test_i01_*` 56); R1–R6 resolved (R6 canonical = raw-bytes `identity_pub_key` — Python correct, Web/Flutter hex-string divergence was a follow-up, resolved 2026-08-31); legacy `block_hash`-on-day-blocks fixed. **Phase 4 (REFACTOR + Group E docs) ✅ DONE (2026-08-29):** `_rebuild_rekeyed_blocks` re-seals via canonical `LedgerChain._hash_key_for_block`; `_content_hash_map` harness DRY; PHPSPEC §2.10 harness citation + Group E docs updated. **Live R2 E2E ✅ GREEN (2026-08-29):** canonical test ledger restored to R2 (genesis `e718daf3…`, 31 blocks) + forward-leg `renew_seed()` `transport=None` fix (isolated push); `test_c2_cli_client_live_r2.py` 2/2 + `test_c2_live_r2.py` 1/1. **Follow-up `identity_pub_key` raw-bytes parity ✅ DONE (2026-08-31):** `C2_IDENTITY_PUB_KEY_RAW_BYTES_PHASE1.md` Phase 3 (GREEN) — raw-bytes `identity_pub_key` in Rust/WASM/FRB + Web/Flutter wrappers, fixtures regenerated `271a413b…`→`9a2db2e2…`.

**Prerequisites:** chain must be a valid canonical 0.4.0+ chain (re-key presumes valid seals/content hashes — see `LEDGER_VALIDITY_WORKFLOW_PHASE1.md`). Web `deriveMk(seed,version)`/`generateSeed()` need a green baseline before the re-key path relies on them.

---

## 🟡 Web: Full vitest suite baseline — hygiene (harness + pre-existing failures)

**Status:** ✅ Complete (2026-08-28). **Inventory:** `docs/planning/WEB_TEST_BASELINE_FAILURES.md`. **Plan:** `docs/planning/WEB_VITEST_HARNESS_PHASE1.md`. Removed the second `test.include` glob; fixed the 3 load errors (`ledger_merge_test.mjs` 105/105, `genesis_gate_test.mjs` 218/218, `sync_indicator_test.mjs` 32/32); renamed 8 mis-named node suites `*.test.mjs`→`*_test.mjs`; patched 2 `verifyLedgerChain` mock gaps; added a 2-assertion config meta-test. `npx vitest run` clean: 9 files / 119 passed / 1 skip / 0 fail / 0 errors.

**What:** `npx vitest run` in `phpoc-web/` now discovers only true vitest suites (9 files). All prior noise
is removed: the second `test.include` glob dropped the 51 "No test suite found" + 23 `process.exit` node
suites; the 3 genuine load errors were root-caused and fixed; and 8 node suites that were mis-named
`*.test.mjs` were renamed to `*_test.mjs` (consistent with the other 68). The one genuine failing assertion
file (`settings_genesis_component.test.mjs`) was fixed earlier (2026-08-27). **Full `vitest run`: 0 failures**
(119 passed / 1 intentional `it.skip`).
The remaining 77 non-green files are harness/config noise, not test failures: the `vite.config.js`
`test.include` glob `**/*_test.?(c|m)[jt]s?(x)` pulls node `--test` suites into vitest (51 "No test suite
found" + 23 `process.exit` aborts), plus 3 genuine load errors (`genesis_gate_test.mjs`, `ledger_merge_test.mjs`,
`sync_indicator_test.mjs`). Unrelated to C-2 Seed Re-Key Web (34/34 GREEN).

**Next action:** (1) drop the second `include` glob from `vite.config.js`; (2) fix the 3 load errors;
(3) ~~optional Phase 4 REFACTOR for `settings_genesis_component.test.mjs` (latest-request-wins guard for E2)~~ **DONE (2026-08-27)** — `checkGenesis` helper + latest-request-wins guard, `saved`→boolean `justSaved`.

---

## 🟠 Commonplace Book — Separate Sealed Chain (Flutter-first)

**Plan:** `docs/planning/flutter/COMMONPLACE_BOOK_PHASE1.md` (Phase 1 blueprint, 55 assertions across groups A–F)
**ADR:** ADR-031 (Commonplace Book — separate sealed chain, shared master key)
**Status:** ✅ **4-PHASE TDD COMPLETE (2026-08-21)** — Phase 3 GREEN 55/55; Phase 4 REFACTOR done (shared `SealableChain` mixin, dedup with ledger layer, 349/349 GREEN).

**What:** A personal thematic library of passages (title, `tags`, `entry`, optional ad-hoc k/v — **no**
`comment` field) stored as a **separate, exportable `commonplace.json`** sealed chain. Reuses the activity
ledger's chain/crypto machinery under a **new `commonplace` block type** in the ADR-029a per-type seal
whitelist, but is a structurally independent chain file with its own genesis. Shares the **same seed → same
MK** as the main ledger so it participates in the shared passphrase + key-rotation (ADR-026) workflow.

**Key decisions (ADR-031):**
- Separate sealed `commonplace.json`, not integrated with the activity `ledger.json` (D1, D7, D11)
- Same seed → same Master Key; **separate genesis block** + separate sealed chain file (ADR-031 §2)
- Reuse `chain.py`/`chain.dart` machinery, parameterized; add a `commonplace` block type (D4, D9)
- Entry schema: `title`, `tags`, `entry` + optional ad-hoc k/v; **no `comment`**
- Commit into **ledger-style sealed day-grouped blocks**, **append-only** (D5 — no in-place edits)
- **All content encrypted at rest** (D2 — title/tags/entry/k/v all AES-CTR encrypted)
- Same-passphrase unlock; shared key rotation re-encrypts both books
- Staging → commit workflow (D11: staging rows never reach sealed blocks)
- Same Worker transport, **separate R2 path** (`commonplace/...`)
- Tag-search blind index **deferred** for now (decrypt-and-scan initially)
- **Clients:** Flutter first → then Web → then CLI

**Phase 1 (blueprint):** Flutter Commonplace chain engine only — `lib/data/commonplace/`
(`commonplace_chain.dart`, `commonplace_engine.dart`, `commonplace_storage.dart`). 55 assertions across
A (genesis, 11), B (day-block, 12), C (append/truncate/verify, 8), D (engine commit/verify/read, 10),
E (separate-file storage, 9), F (ad-hoc k/v, 5). No UI, no sync, no blind index, no rotation wiring yet.

**Chain-engine slice (Phases 1–4):** ✅ complete — `lib/data/commonplace/` (chain/engine/storage) + shared
`lib/data/ledger/sealable_chain.dart` mixin. 55/55 phase tests GREEN, full Flutter data/services 349/349
(ledger layer) GREEN, no new failures. Next actions are the follow-on slices below.

**Follow-on slices (separate BACKLOG items as they're planned):**
- UI wiring (Commonplace Book screen, add/edit-not-in-place entry, topic/tag index)
- Remote sync via same Worker under a new R2 path + MK-derived device cookie
- Shared key-rotation extension so ADR-026 also re-encrypts Commonplace chain(s)
- Tag-search blind index (encrypted, MK-derived) — deferred
- Web + CLI parity ports

### ✅ Commonplace UI wiring — screen + add-entry + tag/topic index

**Status:** ✅ Complete (4-phase TDD — Phase 1 blueprint: `docs/planning/flutter/COMMONPLACE_BOOK_UI_PHASE1.md`; 40/40 GREEN; full suite +2050/0 fails; analyzer 0 on changed files; Phase 4 REFACTOR done 2026-08-23).

**What:** The Commonplace Book's user-facing surface. When the Book Switcher is set to `commonplace`, the
shell (`AppScaffold`) swaps its child content to Commonplace screens instead of the ledger Dashboard/History/
Sync/Settings. Includes:
- **Commonplace Book screen** — list the committed Commonplace entries (read via `CommonplaceEngine.readEntries()`)
  with title, entry passage, tag chips.
- **Add entry** — capture `title` + `tags` + `entry` (passage) + optional ad-hoc k/v; staged locally, committed
  via `CommonplaceEngine.commit()` into day-grouped sealed blocks (D11 — staging never in `commonplace.json`).
- **Edit is add-not-in-place** — append-only (D5): refinements are new entries, never in-place edits.
- **Topic / tag index** — browse/group the library by tag/topic; tag-search uses decrypt-and-scan initially
  (blind index deferred).

**Needs a service layer** (not yet present): a `CommonplaceService` (mirrors `SyncService`) that owns a
`CommonplaceStorage` + `CommonplaceEngine` over a file/SQLite-backed store, provides a staging/draft area,
and exposes `addEntry`, `commit`, `readEntries`, `verify`, and tag/topic queries. Provider wiring needed
(no `commonplaceServiceProvider` exists today). 4-phase TDD, starting with Phase 1 test-exploration.

### ⏸️ Commonplace remote sync — same Worker, new R2 path

**Status:** ⏸️ Pending (depends on UI wiring).

**What:** Sync the Commonplace chain the same way the ledger syncs — same Worker transport, a **separate R2
path** (`commonplace/...`), and an **MK-derived device cookie** (mirrors the ledger's cookie auth-gating
model). Staging rows for the Commonplace book sync like ledger staging rows.

**Unblock criteria:** Commonplace UI wiring (add/commit/read) is done so there is content to sync.

### 🟠 Commonplace shared key-rotation extension — ADR-026 (amended by ADR-026a)

**Status:** 🟠 Flutter Phase 1 (test-exploration blueprint) DONE — `docs/planning/flutter/COMMONPLACE_BOOK_KEY_ROTATION_PHASE1.md` (**48 assertions, groups A/C/D/E — re-scoped to hard-only**). **D-ROT-1 resolved by ADR-026a (2026-09-07)**; blueprint re-scoped (soft rotation + per-block `key_version` + per-version `verify()` dropped) → next Phase 2 (RED).

**What:** Extend the key-rotation workflow (ADR-026, amended by ADR-026a — **hard-only**, `key_version` out-of-band)
so a rotation **also re-encrypts the Commonplace chain(s)**, not just the activity ledger. The Commonplace chain
shares the seed→MK derivation but stores **no** `key_version` (CP-A10 re-scoped: no per-block/genesis version stamp).

**Flutter prerequisite (larger than the extension):** Flutter has **no ADR-026 rotation at all** — only the C-2
raw-seed replacement (`RekeyService.rekey()`, ADR-032, which already re-encrypts `commonplace.json` with no
`key_version` bump). This slice therefore delivers Flutter `deriveMk(seed, version)` + **hard-only** rotation
(new `KeyRotationService`) + Commonplace lockstep re-encrypt. Per-version MK selection in `verify()` is **dropped**
(ADR-026a: single-MK verify).

**Unblock criteria:** (1) ~~resolve D-ROT-1~~ ✅ **DONE (ADR-026a)**; (2) ~~re-scope the 59 assertions to hard-only~~
✅ **DONE (48 assertions, groups A/C/D/E — Group B dropped, C3/D1/D6/E2/E5/E6 key_version/soft steps removed)** then
Phase 2–4 TDD; (3) then the Web port mirrors it (Slice 6).

### ⏸️ Commonplace tag-search blind index

**Status:** ⏸️ Deferred (decrypt-and-scan initially).

**What:** An encrypted, MK-derived blind index for Commonplace tag search, mirroring the ledger's blind
index (`index.json`) design (I-02). Initially, tag/topic search decrypts-and-scans committed entries; a
queryable blind index is a later optimization.

**Unblock criteria:** Commonplace UI + sync are stable; the blind-index design (I-02) is reused/extended.

### ⏸️ Commonplace parity ports — Web then CLI

**Plan:** `docs/planning/COMMONPLACE_BOOK_WEB_ROADMAP.md` (web port roadmap; engine → switcher → UI → settings, then sync/rotation follow-ons)
**Status:** ⏸️ Pending.

**What:** Port the Commonplace Book (chain engine + UI + sync) to the **Web** (`phpoc-web`) then the **CLI**
(`phpoc_cli`), matching the ledger's cross-client parity. The block format, seal (ADR-029a `commonplace` type
whitelist), and `commonplace.json` shape must converge across clients.

**Unblock criteria:** Flutter Commonplace chain + UI + sync complete and verified.

### ✅ Book Switcher — visible book indicator (UI wiring, first step)

**Status:** ✅ **4-PHASE TDD COMPLETE (2026-08-21)** — Phase 3 GREEN 13/13; Phase 4 clean (analyzer 0, no regressions in `test/features/` baseline).
**Plan:** `docs/planning/flutter/COMMONPLACE_BOOK_SWITCHER_PHASE1.md` (13 tests, groups A–D).

**What:** A shell-level book switcher bar rendered above each page's own AppBar (Dashboard / History /
Sync / Settings) via `AppScaffold`. Introduces the `Book` identity (`ledger` ↔ `commonplace`) + selection
state only — no content swap yet (keep the ledger UI until the Commonplace screens are built).

**Implementation:** `enum Book` + `bookProvider` (Riverpod StateNotifier) in `lib/features/shared/book_switcher.dart`;
persistence mirrors the theme-mode pattern (`_keyBookMode` / `getBookMode` / `setBookMode` in `lib/data/storage/preferences.dart`);
`AppScaffold` renders `BookSwitcher` above the page child.

**Decisions:** selection persists across restarts in `AppPreferences`; switcher renders `BookSwitcher` bar
(name + dropdown), not a full header. Tests: new `test/features/book_switcher_test.dart` (13); update
`test/features/navigation_test.dart` to mount its routers under a `ProviderScope` (production `main.dart`
always wraps in one). Dashboard content intentionally untouched (user decision).

---

**Plan:** `docs/planning/flutter/STAGING_OVERHAUL_PHASE1.md` (110 assertions, 11 groups)
**Completed:** 2026-07-28 — Full 4-Phase TDD. Phase 4: 6 improvements across 3 files.
- **Phase 1:** 110 assertions blueprinted across 11 groups (A–K)
- **Phase 2:** 111 RED tests across 7 files
- **Phase 3:** 111/111 GREEN + 125/125 old tests pass
- **Phase 4:** 6 improvements (conciseness: consolidated `_readColumn`, deduplicated `_dedupKey`/`_mapDedupKey`, extracted `_inDateRange()`, deduplicated `_doPush()` retry; clarity: extracted `_buildActivityData()` + `_decodeActivityBlob()`). Full suite: 1339/1341 GREEN.

**Deliverables delivered:** ActivityIdGenerator, StagingStore, StagingMigration, StagingHashIndex, row-level SyncService mutations, commitAndSync pipeline, debounced auto-push, unified Sync button with checkboxes, offline queue, syncStatus stream.

---

## ✅ Flutter Ledger Verify & Commit Fix (6 pre-existing ledger failures)

**Status:** ✅ **4-Phase TDD COMPLETE.** Phase 3 GREEN (12/12) fixed all 6 S1–S6 failures; Phase 4 (REFACTOR) clean — removed unused `chain.dart`/`index_manager.dart` imports from `engine_test.dart`, replaced `if (x != null)` map entries with null-aware `?x` in `summary_policy.dart`, removed dead `_buildDayBlock` fixture, renamed local helper decls per `no_leading_underscores`. `test/data/ledger/` 279/279 GREEN; `flutter analyze` clean on both files. `docs/planning/FLUTTER_LEDGER_VERIFY_FIX_PHASE1.md`.

**Why:** 6 pre-existing failures in `phpoc-flutter/test/data/ledger/` (verified unchanged before/after the ADR-029a seal port). Separate 4-phase TDD workstream; Ph-6 Phase 4 (REFACTOR) resumes after.

| # | Test | Root cause | Fix target |
|---|------|-----------|------------|
| S1–S3 | K2/K3/K4 (`chain.verify()`) | `verify()` requires `content_hash` at ≥0.4.0; K-fixtures build entries with no valid `content_hash` | `chain.dart` (`buildDayBlock`/`commit`) + K-fixtures |
| S4 | F15 (empty title encrypt) | `engine.dart:61` rejects `title:''` before `_prepareEntries` can encrypt; `_prepareEntries` already handles empty-title encrypt | `engine.dart` commit validation |
| S5–S6 | AE2/AE4 (date-less legacy commit) | `commit()` feeds a date-less prev day into `YearMonthSummaryPolicy` → duplicate/malformed summaries; policy unit (AD1–AD3) passes — integration bug | `engine.dart` + `summary_policy.dart` |

**Groups:** A = 3 (empty-title encryption), B = 3 (date-less commit integration), C = 3 (positive content-hash verify), D = 3 (regression guards). **BLOCKER(s):** none.

---

## 🟠 CCS: Cross-Client Staging Sync & Reconciliation

**Goal:** Full staging sync interoperability across Flutter, Web, and CLI.
**Primary reference:** `docs/reference/CROSS_CLIENT_STAGE_SYNCING_REFERENCE.md` §12 (abstract workflow)
**Implementation plan:** `docs/planning/CROSS_CLIENT_REMOTE-LOCAL_STAGING_SYNC-RECONCILIATION_PLAN.md` (scorecard, phases, dependency graph)
**Consolidates:** B-04, B-05, ADR-025, P3

### Canonical Format (All Decisions Resolved ✅)

| Decision | Resolution |
|----------|-----------|
| Transport model | Single blob + hash index (Model C) — retire per-row CRUD (`row_sync.js`) |
| Blob path | `staging/blob` (canonical) |
| Hash index path | `staging/hash_index.json` |
| Entry identity | `activity_id` as single primary key; `entry_id` legacy only |
| Merge tie-break | Local-wins on equal `updated_at` |
| Envelope `updated_at` | Omitted (hash index supersedes) |
| JSON serialization | Compact (no whitespace) |
| Obfuscation | Flutter/Web scheme (simpler than CLI 4-tier) |
| `committed` flag | Canonical row field (cross-device cleanup signal) |
| Backward compat | Immediate cutover (single user — no migration window) |

### Status Matrix

| Client | `staging/blob` | Hash Index Wired | `activity_id` | Local Row Store | Sync Gate Wired |
|--------|----------------|-----------------|---------------|-----------------|-----------------|
| **Flutter** | ✅ | ✅ | ✅ | ✅ SQLite | ✅ |
| **Web** | ❌ old path | ❌ code exists, not wired | ✅ | ✅ IndexedDB | ❌ |
| **CLI** | ✅ | ✅ | ✅ | ❌ `staging.json` | ❌ |

### Already Completed (Foundation)

- ✅ **B-03:** Flutter Staging Schema Overhaul — SQLite row store, activity IDs, hash index, debounced auto-push (`staging/blob`) — `STAGING_OVERHAUL_PHASE1.md` (110 assertions)
- ✅ **B-04:** Flutter Row-Level Sync Wiring — `_fastPathRowLevel()`, `_reconcileAndClaimRowLevel()`, `StagingPaths.remoteRowLevelBlob`, merge via `mergeEntries()` — `B04_ROW_LEVEL_SYNC_PHASE1.md` (56 assertions, 54/54 GREEN, Phase 4 done)
- ✅ **B-05c:** CLI transport alignment — `staging/blob` path, `StagingHashIndex`, `ActivityIdGenerator`, compact JSON — 52/52 GREEN
- ✅ **B-05b old status was inaccurate:** Web `RowStagingStore` exists (GREEN) but sync gate (`sync.js`) still uses `staging/blobs/current.json` — no references to `RowStagingStore` or `staging/blob` in `sync.js` (verified 2026-08-07)
- ✅ Canonical format decisions resolved (see table above)
- ✅ Worker generic blob handlers serve any R2 path — no Worker changes needed for single-blob model

---

### ✅ CCS-1: Flutter — Close Remaining Gaps ✅

**Status:** ✅ 4-Phase TDD Complete (2026-08-07).

**Phase 1:** 30 assertions → `docs/planning/CCS1_PHASE1.md`
**Phase 2:** 30 RED (9 pass/21 fail) → `phpoc-flutter/test/data/sync/ccs1_gap_closure_test.dart`
**Phase 3:** 30 GREEN → `sync_service.dart` + `device_cookie.dart`
**Phase 4:** 2 improvements — extracted `_filterRemoteRowsForMerge()` (modularity/clarity: names the 8-line remote-row filtering lambda), extracted `_afterMutation()` (conciseness: deduplicates `_touchLocalCookie()`+`_schedulePush()` pattern repeated 6× across mutation wrappers)

**Gates closed:**

| # | Gate | Fix | Lines |
|---|------|-----|-------|
| 1 | R7 | Push hash index after blob in `_pushStagingRowsToRemote`, `pushToRemote` | `sync_service.dart` |
| 2 | R4 | Filter committed rows in `_pushStagingRowsToRemote` + `_reconcileAndClaimRowLevel` (remote-committed-only) | `sync_service.dart` |
| 3 | A2 | Check cookie existence before TTL; return `reauthNeeded` on expiry; `isValidLocally` no longer destroys cookie | `sync_service.dart` + `device_cookie.dart` |
| 4 | F1 | Implement `hasPendingWrites()`; skip network in `checkAndSync` on zero writes | `sync_service.dart` |

**~~Remaining known issue~~ RESOLVED ✅:** `_pushBlobOnly()` + `StagingPaths.remoteStagingBlob` — old-path zombie (`staging/blobs/current.json`). **2026-08 Option A (full legacy-LocalCache retirement) complete via 4-phase TDD: P1 ✅, P2 (RED Z1–Z10) ✅, P3 (GREEN) ✅, P4 (REFACTOR) ✅ — Z1–Z10 all GREEN.** `stagingStore` required/non-null; all legacy blob branches deleted. P4: removed duplicate auto-push header + over-indentation in `end`/`pause`/`unpause`; moved `LocalCache.computeDuration` → `FormatUtils.computeDurationMsec`; collapsed the `_reconcileAndClaim()` wrapper into `_reconcileAndClaimRowLevel()` (`docs/planning/ZOMBIE_BLOB_CLEANUP_PHASE3.md`).

---

### ✅ CCS-2: Web — Wire Row-Level Sync (Option B) — COMPLETE

**Status:** ✅ Complete (4-phase TDD). **Option B** adopted — `LocalCache` stays the authoritative CRUD/DTO store; a row-level **reconcile layer** threads canonical-row (activity_id) semantics through `SyncService.checkAndSync()` while preserving the DTO contract. Unified 4-phase plan: `docs/planning/CCS2_PHASE1.md` (24 assertions; **14 new RED** across Groups A/B/C + U-rehome, **10 🟢 anchors**).

| Phase | Deliverable |
|-------|-------------|
| P1 ✅ | Blueprint `docs/planning/CCS2_PHASE1.md` |
| P2 ✅ | RED tests `phpoc-web/test/ccs2_row_level_reconcile_test.mjs` |
| P3 ✅ | GREEN — merged into `sync.js` `_reconcileDifferentDevice` via `mergeRows` (activity_id LWW local-wins-on-tie); `dtoToCanonicalRow` exported from `remote_sync.js`; canon/legacy blob bridge; committed-exclusion; C2 status-only fast-path detection |
| P4 ✅ | REFACTOR — extracted `_mergeRemoteIntoLocal()` + module-level `_rowsFromRemoteBlob()`; removed dead `compareStagingHashIndexes`/`computeHashForIndex` imports |

**Result:** CCS-2 suite **41/41 GREEN**; full web suite no regressions (76/14, 14 pre-existing env/WASM/DOM). 21 `sync_service_test` ledger-chain failures remain known/out-of-scope.

**Explicitly NOT done (Option A deferred):** migrating `SyncService` CRUD to `RowStagingStore` as authoritative store — deferred to a future CCS task. Tracked in `docs/planning/WEB_STAGING_OPTION_A_PHASE1.md`.

**Blocks:** CCS-4 (Web cross-client testing).

---

### ✅ Web: staging `updated_at` persistence (Option A) — fix cross_client 2.4c ✅

**Status:** ✅ 4-Phase TDD Complete (2026-09-03). Phase 1 blueprint (`docs/planning/WEB_STAGING_UPDATED_AT_PHASE1.md`, 14 assertions) → Phase 2 RED (13 RED + 1 guard) → Phase 3 GREEN → Phase 4 REFACTOR.

**What:** The legacy `LocalCache` path (`entries` key) never persisted `updated_at` (PHPSPEC §8.1 requires it). `_mergeRemoteIntoLocal` backfilled both local and legacy-remote rows to the same `Date.now()` → artificial LWW tie → local-wins masked cross-device end propagation (`cross_client_web_test.mjs` 2.4c). Fixed: persist/bump `updated_at` through `LocalCache.append/update/addPause/closePause/_rawToDto/_dtoToRaw` + emit it in `canonicalRowToDTO`/`rawEntryToDTO`. **Phase 4 (REFACTOR):** fixed a same-millisecond capture/merge tie flake (backdated local `updated_at` in `cross_client_web_test.mjs` 2.4) + documented `updated_at` in the `StagingEntry` typedef/storage-format comments. **Resolved follow-on:** Flutter's terminal-state rule (Option B/C) is now **ADR-033** — see the dedicated backlog entry below.

---

### ✅ Terminal-state rule — "ended" is permanent (ADR-033) ✅

**Status:** ✅ 4-Phase TDD Complete (2026-09-03) — `docs/planning/TERMINAL_STATE_END_RULE_PHASE1.md` (Groups K/L/M/N). Implemented Web `mergeRows`/`_mergeRemoteIntoLocal` + Python `merge_rows` + PHPSPEC §8.5. K/L/M/N all GREEN (24 web / 9 M / 4 N). **Phase 4 (REFACTOR):** named the terminal-state branch (`terminalEndWins` / `_terminal_end_winner` in `remoteWins`/`_remote_wins`) + deduped the 3× merged-row construction into `buildMergedRow` (mirrors Python `_build`). Regression: full Python suite 2690 pass / 1 skip (3 live deselected), web row_sync 108 / ccs2 41 / cross_client 78 / sync_service 316 / staging_alignment 24 all GREEN.

**What:** ADR-033 — once any device marks an activity `ended`, it is permanent; a peer's `active`/`paused` copy never re-opens it regardless of `updated_at`. Flutter already implements the rule (`merge_engine.dart` `mergeEntries`); port to Web `mergeRows` + `_mergeRemoteIntoLocal` (its `remoteWonIds` rebuild must recognize terminal-state wins, else `is_active:true` leaks back) and Python CLI `merge_rows`, and document in PHPSPEC §8.5.

---

### ✅ CCS-3: CLI — Build Row-Level Store + Wire Sync Gate ✅

**Status:** ✅ 4-Phase TDD Complete. Store-level foundation (tasks 1–3) covered by `tests/test_sqlite_staging.py` (104 tests GREEN); sync-gate wiring (tasks 4–8) covered by `tests/test_cli_sync_gate_wiring.py` (**60/60 GREEN**). **Phase 4 (REFACTOR):** extracted `StagingService._resolve_device_id()` (dedup device-identity resolution across `_ensure_cookie`/`_reconcile_and_claim`/`push_to_remote`/`push_blob_only`; removed dead nested `_remote is None` guards) and `_remote_entries_to_dtos()` (consolidates raw→DTO conversion across `_push_on_fast_path`/`_reconcile_and_claim`/`_merge_remote_into_local`); simplified `dtoToCanonicalRow` device_id default. Full suite GREEN: 2535 pass / 1 skip / 0 fail.

**Plan:** `docs/planning/CLI_SYNC_GATE_WIRING_PHASE1.md` (Phase 1–3 done)

**What needs to happen:**

| # | Task | Source file |
|---|------|------------|
| 1 | Implement `SqliteStagingStore` — schema: `(activity_id TEXT PK, activity_status TEXT, activity TEXT, updated_at INTEGER)` | new file |
| 2 | Implement CRUD: `getAllRows()`, `putRow()`, `deleteRow()`, `getRow()` | new file |
| 3 | Implement `migrate_from_staging_json()` — one-shot conversion, generate activity_ids if missing | new file |
| 4 | Wire `StagingHashIndex.build(store)` — reads from SQLite, builds sorted index | `core/staging_hash_index.py` |
| 5 | Wire `SqliteStagingStore` into `StagingService.check_and_sync()` — replace LocalCache reads/writes | `domain/staging/service.py` |
| 6 | Switch merge to activity_id-based LWW (currently entry_id-based) | `domain/staging/merge_engine.py` |
| 7 | Update `_reconcile_and_claim()` to use StagingStore + mergeEntries | `domain/staging/service.py` |
| 8 | Tests: SqliteStagingStore CRUD (~30), migration (~10), sync gate wiring (~30), integration (~20) | test files |

**Test plan:** ~66 tests from `ROW_LEVEL_STAGING_SYNC_PLAN.md` categories E–J.

**Effort:** Medium (~1-2 days). **Blocks:** CCS-4 (CLI cross-client testing).

---

### 🟠 CCS-4: Cross-Client E2E Testing

**Status:** ✅ Complete — Phases 1–4 ✅ (Phase 1 blueprint, Phase 2 RED, Phase 3 GREEN, Phase 4 REFACTOR: added `_canonical_json` helper in `row_merge.py` to DRY canonical compact activity serialization). CCS-4 Phase docs: `CCS4_PHASE1/2/3/4.md`.

**Depends on:** CCS-2 ✅ (Web), CCS-3 ✅ (CLI)

**Goal:** Verify full staging sync interoperability between all client pairs against a live Worker.

**Test pairs:**

| Pair | What to Verify | Test Environment |
|------|---------------|-----------------|
| Flutter ↔ Web | Same MK → create entries on Flutter, sync, pull on Web → entries match | Emulator + Vivaldi browser |
| Flutter ↔ CLI | Same MK → create entries on Flutter, sync, pull via CLI → entries match | Emulator + Python CLI |
| Web ↔ CLI | Same MK → create entries on Web, sync, pull via CLI → entries match | Vivaldi browser + Python CLI |

**Key assertions per pair:**
1. Hash index is byte-identical across clients (same SHA-256)
2. Obfuscated blob is byte-identical (same plaintext + MK → same ciphertext)
3. Merge produces identical result regardless of which client merges
4. Cookie specifier matches across clients (same MK + device_id → same specifier)
5. Committed entries cleaned up on both sides after one client commits

**Existing E2E infra:** `tests/test_cross_platform_integration.py` (CLI ↔ Worker), `BROWSER_E2E_TEST_PLAN.md` (Web E2E).

**Effort:** Medium (~1-2 days). **Blocks:** None (final validation gate).

---

## 🟡 Staging Change Detection + Cookie CAS — `staging_hash` + `seq` in the device cookie (ADR-034)

**Plan:** `docs/planning/STAGING_CHANGE_DETECTION_PLAN.md`
**ADR:** ADR-034 (`docs/design/ARCHITECTURAL_DECISIONS.md`)
**Design:** `docs/design/STAGING_CHANGE_DETECTION_DESIGN.md` (DS1–DS9, canonical §4, `seq`+CAS §3a, invariants §9)
**Status:** 🟡 In progress — design adopted. **P0 parity gate COMPLETE (4-phase TDD, 2026-09):** `compute_staging_hash` (Python `row_merge.py`, `comment` ''→null) · `computeStagingHash` (Web `remote_sync.js`) · `computeStagingHash` (Flutter `lib/data/sync/staging_hash.dart`) — Python 11/1skip, Web 5/5, Flutter 6/6. **Phase 4 (REFACTOR) DONE:** Web inlined SHA-256 extracted to `src/crypto/sha256.js` (`sha256Hex`). **P1 cookie schema + Worker CAS COMPLETE (4-phase TDD, 2026-09):** remote `staging_hash`+`seq`, local `last_seen_hash`+`last_seen_seq`, monotonic `next_seq()` ×3, Worker `isStaleWrite` CAS guard + `readCookieSeq` — Python 7/7, Web 6/6, Worker hermetic 9/9, Flutter 29/29; full suites GREEN (Python 2748/2skip). Live J6–J10 deferred (Worker deploy). **P2 mutation flow COMPLETE (Phases 1–4, 2026-11-15: Phase 3 GREEN `fb48737` + Phase 4 REFACTOR `537c5c6`). P3 read-flow hash gate COMPLETE (4-phase TDD, 2026-12-18):** `check_and_sync`/`_fastPathPhase`/`checkAndSync` compare remote `staging_hash` vs local `last_seen_hash` — equal→skip blob pull (Python still pushes pending writes via F3; Web/Flutter skip via auto-sync), different/missing→pull+merge. 18/18 GREEN (Python 6 + Web 6 + Flutter 6). **P4 polling removal + hash unification COMPLETE (4-phase TDD, 2026-12-22):** Python F3 `.last_push_hash` helpers deleted + `local_changed` = `_compute_canonical_staging_hash != last_seen_hash`; Web `computeHashForIndex` + encrypted-index SHA push retired (`clearRemote` still deletes legacy SHA); Flutter periodic timer + `PeriodicSyncCoordinator`/`PeriodicSyncOrchestrator` + `periodicSyncCoordinatorProvider` deleted; CLI daemon 60s `pull_check` removed. Suites green (Python 2775/2sk, Web sync 311 + ccs2 41 + alignment 23, Flutter 2359/~4). **next = P5 live Worker CAS E2E.**

**What:** Add a `staging_hash` field (SHA-256 of canonical plaintext non-committed staging rows) to the
remote device cookie + a `last_seen_hash` mirror to the local cookie, so any client detects remote
staging changes in one ~200-byte cookie pull with no decryption. In the **same migration** (merged from
convergence-plan C4), add a monotonic `seq` + Worker CAS stale-write guard. Replaces timer polling
(Flutter 5s, CLI daemon 60s) with **event-driven** reconciliation (login / reauth / reads / mutations).
Unifies the CLI F3 `.last_push_hash` and Web encrypted-index SHA under one key-independent digest.
Merge semantics unchanged (ADR-033 terminal-state / LWW / committed-filter).

**Next action:** **P5 live Worker CAS E2E (J6–J10)** — deploy the staging Worker (`npx wrangler deploy -c wrangler.testing.toml`) + `PHPOC_API_KEY`, then run `worker/test/cookie_cas_live.test.ts`. Requires wrangler auth. (P0–P4 all COMPLETE; P5 is the last ADR-034 phase.)

**Effort:** ~5.5 days (shared helper + parity vectors, cookie schema ×3 + Worker CAS, mutation/read
wiring ×3, polling removal + hash unification, cross-client E2E). **Blocks:** nothing.

---

### ✅ Staging Auto-Sync: Flutter — Upgrade Auto-Push to Bidirectional Sync

**Status:** 4-Phase TDD COMPLETE. **Plan:** `docs/planning/STAGING_AUTO_SYNC_PLAN.md`

**What:** Replace `_doPush()` → `_attemptPush()` (push-only) with `checkAndSync()` (pull + merge + push). Every staging mutation automatically syncs bidirectionally instead of just pushing.

**Tests needed:** 4 new tests (AS1–AS4) for bidirectional merge, reauth handling, no-transport safety, fast-path efficiency.

**Effort:** Small (~1-2 hours). **Blocks:** Nothing.

---

## 🟡 Web: ADR-030 ledger-aware ownership-handoff auto-sync (parity with Flutter)

**Plan:** `docs/planning/WEB_LEDGER_AUTO_PULL_PHASE1.md` (Phase 1 blueprint)
**Status:** ✅ Complete (2026-08-11) — 4-Phase TDD done. Phase 3 GREEN (17/17 in `web_ledger_auto_pull_test.mjs`); Phase 4 REFACTOR extracted `SyncService._dropSealedUncommitted` (pure id-set filter replacing the inline double-negative in `_mergeRemoteIntoLocal`, mirroring Flutter `MergeEngine.dropLedgerCommitted`). No behavior change; full suite GREEN.

**What:** Bring `phpoc-web` in line with Flutter's ADR-030 ownership-handoff flow so a Web device that
re-authenticates on a device switch pulls the remote ledger (block-count-gated) before reinstating
staging ownership, then drops UNCOMMITTED sealed staging rows (Scenario 5) while keeping committed
display rows. Concretely:
- **W1** — wire a block-count-freshness ledger pull into `SyncService._reconcileAndClaim()` before
  `_reconcileDifferentDevice()` (reuse `WorkerImportSource.checkForRemoteChain`/`fetchChain`); fail-safe on error.
- **W2** — drop UNCOMMITTED merged rows whose `activity_id` is sealed in the local ledger after the
  canonical-row merge; keep committed rows; empty-ledger no-op.
- **W3** — add a Web `_ledgerActivityIds()` derivation from `LOCAL_LEDGER_BLOCKS` day-block entries.

**Tests:** 13 assertions (node-unit, `phpoc-web/test/web_ledger_auto_pull_test.mjs`) across groups
W1 (5), W2 (5), W3 (3).

**Effort:** Medium (~half day). **Blocks:** Nothing (proves §12 rule #11 parity for Web).

---
## ~~🔴 B-02: Flutter — Auto-push staging blob on every mutation~~ (subsumed by B-03)

B-02's scope (debounced auto-push on mutation) is folded into B-03 deliverable #4. The broader architectural changes (activity IDs, row schema, commit-and-clean) make B-03 the correct tracking unit.

---

## ✅ Completed: Web Staging Committed-Flag Loss

### B-01: Committed ledger entries duplicated as staging (web sync) ✅

**Plan:** `docs/planning/WEB_STAGING_COMMITTED_FLAG_LOSS_PHASE1.md`

**Completed:** 2026-07-15 — Full 4-phase TDD.
- Phase 1: 27 assertions across 5 groups (A–E)
- Phase 2: 28 RED tests across 4 files
- Phase 3: 3 bugs fixed — `entry_dto.js` (committed/block_index in rawEntryToDTO + rawCommittedEntryToDTO), `remote_sync.js` (serialization in pushBlob), `sync.js` (post-merge committed filter in `_reconcileDifferentDevice`)
- Phase 4: 2 refactors — fixed undefined `mk` bug, removed dead `_reconcileSameDevice`

---

## ✅ Completed: Phase 0 — Doc Fixes

| # | Sev | Action | File | What changed |
|---|-----|--------|------|-------------|
| I-08 | 🟠 | Add Known Limitations section | `docs/spec/PHPSPEC.md` | New section + TOC entry: HMAC≠signature, plaintext index/staging, key-derived device IDs, no key rotation. Cross-linked to BACKLOG. |
| I-10 | 🟡 | Fix zero-dependency claim | `docs/spec/PHPSPEC.md` §1.1 | Changed to "CLI reference implementation uses only Python stdlib crypto. Web/mobile use a shared Rust crypto core." |
| I-13 | 🟡 | Fix Invariant #1 | `docs/reference/MAP.md` Architecture Invariants §1 | Scoped to CLI + web/mobile exception. |
| I-14 | 🟡 | Remove forward-looking content | `docs/spec/PHPSPEC.md` §5.5, §6.1, §9.3 | Bumped version to 0.4.0; removed forward-looking framing; deleted future v0.3.0→v0.4.0 migration section. |
| I-15 | 🟢 | Fix AES-128 justification | `docs/spec/PHPSPEC.md` §2.6 | Replaced incorrect "effective security level is 256 bits" with accurate AES-128 justification. |
| I-16 | 🟢 | Delete duplicate paragraph | `docs/spec/PHPSPEC.md` §9.3 | Removed duplicate "cascades through the entire chain" paragraph. |

**Completed:** 2026-07-15 — All 6 doc fixes applied, no code impact.

---

---

## ✅ Phase 1 — Complete: Staging Alignment + E2E

### 1a. Align web staging sharing with CLI ✅

**Plan:** `docs/planning/ALIGN_WEB_STAGING_SHARING_WITH_CLI.md`
**Completed:** Stages 1.1–1.5 all done.

### 1b. Browser E2E tests ✅

**Plan:** `docs/planning/BROWSER_E2E_TEST_PLAN.md`
**Completed:** E2E-03 (9/9), E2E-04 (4/4), E2E-05 (Phases 1-4), E2E-06 (complete), E2E-07 (13/13) — all 5 E2E tests pass.

---

## 🟡 Phase 2 — Low-Effort Code Fixes

*After Phase 1. Small, low-risk changes that improve correctness.
Ordered per flaw-doc recommended attack sequence: naming → salt → integrity → platform warnings.*

### I-04 🟠: Rename HMAC "signature" → "seal"/"tag" — PENDING

**Status:** 🔜 Not started. No Phase 1 blueprint yet.
**Why:** Misleads implementers about security properties. Must happen before real Ed25519 is added.
**Flaw doc attack order:** Step 2 (naming fixes).

**Partial progress (from I-01 key rotation work):**
- ✅ Block field name `identity_seal` used in `build_day_block()` (Python + JS)
- ✅ Dual field acceptance: `identity_seal || signature` in both `chain.py` and `chain.js`
- ✅ Methods `mac()` and `verifyMac()` added to `crypto.py`

**Remaining:**
| File | Change |
|------|--------|
| `docs/spec/PHPSPEC.md` §2.7, §4, §5.3 | Rename `signature` field → `identity_seal` in all block type tables, examples, and validation rules (~10 occurrences) |
| `security/crypto.py` | Rename `signature` parameter → `seal_hex` in `verify_seal()` (3 locations: abstract base, JS bridge, seal implementation) |
| `domain/ledger/chain.py` | Rename `signature` parameter in `verify_seal()` |
| All test files | Update field names and parameter names |

**Effort:** ~1 hour (mostly spec + parameter rename, field-level rename already done). **Blocked by:** nothing.

### I-05 ✅: Per-user PBKDF2 salt

**Why:** Fixed `b"session-salt"` enables cross-user rainbow tables when passphrases are reused.
**Flaw doc attack order:** Step 3 (salt fix).

**Completed:**
- ✅ `security/auth.py`: `derive_pdk_salt()` — `SHA-256(identity_pub_key)[:16]` per-user salt
- ✅ `get_pdk_salt_from_genesis()` — reads genesis pub_key, falls back to `b"session-salt"` for old ledgers
- ✅ `OLD_SALT = b"session-salt"` — backward-compat salt detection (tries new first, falls back)
- ✅ `docs/spec/PHPSPEC.md` §2.4 updated

### I-06 🟠→✅: Make `content_hash` required at v0.4.0+

**Why:** Optional means entries without it have zero re-encryption-survivable integrity.
**Status:** ✅ 4-Phase TDD Complete (2026-07-15)

**Phase 3 implementation:**
- `domain/ledger/chain.py`: Added `_parse_format_version()` and `_is_format_version_at_least()` helpers; `verify()` now extracts format_version from genesis and requires content_hash at ≥ 0.4.0
- `phpoc-web/src/ledger/chain.js`: Added version helpers + `_verifyContentHash()` with extensible + legacy fallback algorithms; `_verifyBlockData()` now async, looks up genesis format_version
- `phpoc-web/src/ledger/merge.js`: Added matching content_hash verification with `requireContentHash` parameter; `_verifyChain()` extracts format_version from genesis
- `docs/spec/PHPSPEC.md` §5.5: Updated validation rule and field table; §5.6 pseudocode shows format_version gating

**Test results:** 14 PY + 94 chain JS + 105 merge JS = 213 total I-06 tests GREEN. Full suite: 1853 PY pass, all web tests pass (no regressions).
**Phase 4:** Hoisted `requireContentHash` out of `_verifyBlockData` to `verify()` caller (avoids N redundant genesis reads); aligned `hasContentHash` empty-string check with merge.js.

### I-11 ✅: Add blob obfuscation portability warning + test vectors (Complete 2026-07-15)

**4-Phase TDD:**
- Phase 1: 21 assertions → `docs/planning/I11_BLOB_OBFUSCATION_PORTABILITY_PHASE1.md`
- Phase 2 (RED): 19 PY + 10 Rust integration tests
- Phase 3 (GREEN): `_obfuscate_deterministic()` (Python) / `obfuscate_blob_deterministic()` (Rust) + spec §8.5 portability warning
- Phase 4 (REFACTOR): 2 improvements — deduped `_obfuscate_deterministic()` via `_obfuscate_core(padding_fill=0)`, single `_derive_blob_encryption_keys()` call in `_deobfuscate()`

---

## 🟠 Phase 3 — Encryption Gaps

*After Phase 1. Real security holes that need closing.
Both rated Critical in the flaw documents — they undermine the protocol's core privacy promises.*

### I-03 ✅: Encrypt staging at rest

**Why:** `staging.json` uses `plain:` prefix — on-disk staging is unencrypted, contradicting the protocol's first design principle.
**Flaw doc severity:** Critical. The most recent, most sensitive data is the least protected.
**Status:** ✅ Phase 1-4 complete — 52/52 PY + 35/35 web tests pass. AES-CTR encryption on all staging fields (startTime, endTime, pauses, metadata, device UUIDs) with backward compatibility for legacy `plain:` entries.

| File | Change |
|------|--------|
| `domain/staging/service.py` | Encrypt entries with MK before writing; decrypt on read |
| `domain/staging/remote_sync.py` | Handle encrypted local entries for blob push/pull |
| `phpoc-web/src/sync/sync.js` | Encrypt staging entries in IndexedDB |
| `docs/spec/PHPSPEC.md` §8.2, §8.4 | Document encryption requirement |

**Effort:** ~1 week. **Depends on:** Phase 1a (staging alignment must finish first). **ADR:** ADR-015 (D2 design direction).

**Next action:** After Phase 1a, implement encrypted staging write/read in `service.py` first.

### I-02 ✅: Encrypt blind index + staging field key encryption

**Why:** `index.json` stored `{date: {activity_title: total_duration_ms}}` in plain JSON next to the encrypted ledger. Staging field key names (`startTime_enc`, etc.) were also plaintext, revealing schema structure.
**Status:** ✅ Phase 1-4 complete (2026-07-16). 74 assertions blueprinted, 103 PY + 67 JS tests GREEN. 6 Phase-4 refactors.

**Files changed:**
- `security/crypto.py`: `derive_index_key()`, `derive_field_key()`, `build_field_token_map()`, `STAGING_ENCRYPTABLE_FIELDS`
- `domain/ledger/index_manager.py`: `_load()` / `_flush()` encrypt/decrypt via `_enc` wrapper
- `domain/staging/local_cache.py`: field-name HMAC tokenization, backward compat for legacy `_enc` keys
- `domain/staging/service.py`: `_raw_entry_to_dto()` decodes encrypted field-name tokens from remote blobs
- `phpoc-web/src/ledger/index_manager.js`: `_flush()` / `reload()` encrypt/decrypt via AES-CTR
- `phpoc-web/src/sync/local_cache.js`: `_fieldToken()`, `_encodeDataKeys()`, `_decodeDataKeys()`

**🟡 Follow-up: JS `_fieldToken()` uses SHA-256 without MK (see §I-02a below)**

### I-02a ✅: JS `_fieldToken()` — use MK-derived HMAC for field-name tokens

**Why:** `phpoc-web/src/sync/local_cache.js` `_fieldToken()` uses `SHA256("phpoc-staging-keys-v1" + fieldName)` instead of `HMAC-SHA256(derive_field_key(MK), fieldName)`. This means field-name tokens are the same for every user — an attacker who reads IndexedDB and knows the PHPOC source can trivially map tokens back to field names (`de31e1f1cf5d6fa6` → `startTime_enc`).

**Impact:** Schema obfuscation is weakened — the structure of staging entries is revealed (which fields exist), but the actual field VALUES remain AES-CTR encrypted with the master key. This is defense-in-depth, not a primary encryption failure. The tokens are local-only (IndexedDB), never pushed to remote.

**Fix:** Add `hmac_hex` WASM binding (Rust `hmac_utils.rs` already has the function), add JS wrapper in `crypto/index.js`, then update `_fieldToken()` to use it. Also need `derive_field_key` WASM binding.

**Files:**
- `phpoc-crypto-core/src/wasm.rs` — add `hmac_hex` + `derive_field_key` WASM exports
- `phpoc-web/src/crypto/index.js` — add `hmacHex()` + `deriveFieldKey()` wrappers
- `phpoc-web/src/sync/local_cache.js` — update `_fieldToken()`

**Effort:** ~1 hour. **Depends on:** nothing. **Next action:** Add WASM bindings for `hmac_hex` and `derive_field_key`.

---

## 🔴 Phase 4 — Architectural Rework

*After Phases 2–3. Major features that need design work before implementation.*

### I-01 🔴: Key rotation

**Why:** One MK protects everything forever. Compromise = permanent, catastrophic, no remediation path.
**Flaw doc severity:** Critical — the single biggest architectural gap in the protocol.
**Status:** ✅ Phases 1-4 complete (2026-07-17). ADR-026 implemented: `derive_mk()` + versioned `CryptoManager` in crypto.py, multi-version `verify()`/`verify_block()` with `get_mk_for_version` in chain.py, `get_mk()`/`key_version`/`_keys` in auth.py, `RotateKeysCommand` skeleton in phpoc_cli/rotate_keys.py, JS `deriveMk()` + `CryptoManager` in phpoc-web. 95/95 PY + 13/13 JS GREEN. 5 Phase-4 improvements. **Amended by ADR-026a (2026-09-07):** per-block `key_version` + soft rotation dropped; `key_version` is out-of-band derivation metadata (not a ledger field).

**Required (original, superseded by ADR-026a):** `key_version` field on blocks, re-encryption workflow, coexistence of blocks under different key versions.

| Deliverable | What |
|-------------|------|
| ~~ADR~~ | ✅ ADR-026: versioned MKs, per-block key_version, soft+hard rotation — **amended by ADR-026a** (hard-only, `key_version` out-of-band) |
| `domain/ledger/engine.py` | Key version field + multi-version verification |
| `security/crypto.py` | Re-encrypt entry with new MK |
| Migration | Re-encrypt existing chain under new key |

**Effort:** High (weeks). **Depends on:** I-04 (naming) ✅, I-06 (content_hash required) ✅.

**Next action:** See I-01a below.

### I-01a ✅: RotateKeysCommand execution

**Why:** I-01 built the crypto primitives (versioned MK derivation, multi-version chain
verification) but the actual rotation command is still a skeleton. Without this, the MK
cannot actually be rotated — it's all infrastructure and no action.
**Status:** ✅ Phases 1-4 complete (141/141 PY). **Depends on:** I-01 (crypto foundation) ✅.
**Blocks:** I-09 (device attribution needs rotation to re-derive device IDs).

> **Amended by ADR-026a (2026-09-07):** soft rotation is **dropped** (rotation is hard-only); `key_version` is out-of-band metadata and is **not** written to blocks — so "increment `key_version`" / "update `key_version` on all blocks" below no longer apply.

**Soft rotation deliverables (dropped by ADR-026a):**
- Re-authenticate and verify chain integrity
- Derive new MK (key_version = current + 1)
- Re-encrypt `identity_secret_enc_fallback` with new MK
- Re-encrypt all staging entries with new MK
- Rebuild and re-encrypt blind index with new index key
- Re-derive device cookie with new MK
- Re-seal genesis with new MK (increment `key_version`)

**Hard rotation (`--full`) adds (now the only rotation mode — ADR-026a):**
- Create backup of current chain
- Re-encrypt every entry in every day block
- ~~Update `key_version` on all blocks~~ (dropped — `key_version` is not a block field, ADR-026a)
- Recompute all seals, MACs, and `prev_hash` links

**Files:** `phpoc_cli/rotate_keys.py` (main), `security/auth.py` (`_keys` population),
`domain/ledger/chain.py` (re-seal helpers), `storage/` (backup).

**Effort:** Medium. **Next action:** Phase 1 (test blueprint) → Phase 2-4 TDD.

### I-09 ✅: Hardware-bound device attribution — Phases 1-4 complete

**Plan:** `docs/planning/I09_DEVICE_ATTRIBUTION_PHASE1.md` (49 assertions, 9 groups)
**Why:** Device IDs are derived from MK. Any device with the MK can impersonate any other device.
**Flaw doc severity:** Medium — "device attribution is theater."

| File | Change |
|------|--------|
| `domain/cookie/device_cookie.py` | Derive device ID from MK + device-local secret (UUID4, not from MK) |
| `security/auth.py` | Generate and store per-device secret on first run |
| `phpoc-web/src/sync/sync.js` | Use IndexedDB-stored device secret |

**Effort:** Medium. **Depends on:** nothing.

**Completed:** 2026-07-17 — 49 assertions, Phases 1-4. `_ensure_device_local_secret()` in `security/auth.py`, `derive_device_id(mk, device_local_secret)` in `security/device_identity.py`. Device IDs now use UUID4 device-local secret + MK derivation, not MK alone.

### I-12 ✅: System architecture document (Complete 2026-07-17)

**Deliverable:** `docs/design/SYSTEM_ARCHITECTURE.md` — 11-section comprehensive architecture document synthesizing all 11 directives (D1–D11), 26 ADRs, cross-platform strategy, and reference implementations. Covers: system overview, key hierarchy (seed→MK→sub-keys, versioned MKs, rotation), chain structure (hierarchical lock chain, block types, content hash, verification), staging pipeline (staging vs ledger, entry lifecycle, encryption, blind index), transport layer (Worker, R2 layout, blob obfuscation, device cookie), multi-device sync (lifecycle, hash index fast path, device identity, merge engine, row-level staging), cross-platform strategy (Rust→WASM/.a/.so), crypto core (phpoc-crypto-core structure + ring dependency), web application (React + IndexedDB + WASM architecture), CLI reference implementation (package map), and 25 architectural invariants. Includes cross-reference table to all source documents.

---

## 🔵 Phase 5 — Cross-Client Format Unification

*After architectural work stabilizes. Cross-client format unification may change serialization paths, so it should land before CLI polish.*

### P1: Canonical cross-client serialization ✅

**Problem:** 3 incompatible serializations exist (raw chain, v2 envelope, per-block R2).
**Decision:** Option A1 — Unified canonical JSON serialization (`sort_keys=True`) across all three contexts.
**Completed:** Phases 1-4 complete — 43/43 GREEN. `docs/planning/CROSS_CLIENT_SERIALIZATION_PHASE1.md` (43 assertions, 6 groups).

### Entry hash indent=2 consolidation — ✅ Phase 1-4 complete

**Plan:** `docs/planning/ENTRY_HASH_CONSOLIDATION_PHASE1.md` (17 assertions, 4 groups)

**Completed:** 2026-07-18 — Full 4-phase TDD.
- Phase 1: 17 assertions across 4 groups (A–D)
- Phase 2: 17 RED tests in `tests/test_entry_hash_consolidation.py`
- Phase 3: 4 functions updated — `_verify_ledger_entry_hash` (→ 3-way flex), `_verify_entry_hash` (→ 2-way), `_verify_entry_hash_updated` (→ 2-way)
- Phase 4: 3 improvements — extracted `verify_entry_hash_two_way()` to `helpers.py` (shared by all 3 verifiers), simplified `_verify_entry_hash_flex()` (chain.py), reduced ~30 lines of duplicated hash logic across 3 call sites

---

## 🔵 Phase 6 — CLI Polish

*After cross-client format unification. Polish and performance fixes for the CLI reference implementation.*

### P5: CLI unlock latency — ✅ Phase 1-4 complete

**Plan:** `docs/planning/P5_CLI_UNLOCK_LATENCY_PHASE1.md` (32 assertions, 6 groups)

**Phase 4 improvements:** Extracted `_timeout_s()` in HttpStagingTransport, simplified `effective_key` in RemoteStagingSync.pull(), updated 23 tests for P5 read-only fast path.

### P4: CLI kinks & UX polish ✅

**Status:** Phases 1-4 complete (24 assertions). Phase 4 refactor: extracted `_reauth_staging()` helper (eliminated 6 duplicated re-auth blocks), moved `_list_tags` → `CLIInterface.list_tags()`, explicit `_reauth_notified` init.

---

## 🔵 Phase 7 — Remote Sync

### P3: Remote sync (git-based)

**Status:** Deferred. Infrastructure exists (`GitStagingTransport` implemented, 37 tests pass, blob obfuscation done). Remaining: `init --git-create` (GitHub API PAT → create private repo).

**Note:** Consolidated into CCS goal (§CCS-1 through CCS-4 above) — single-blob + hash index model (Model C) is canonical. Git transport is an alternative backend, not a separate staging architecture.

**Next action:** After cross-client staging sync is fully interoperable.

---

## ✅ Phase 8 — Per-Activity Field Encryption (Complete)

*Allow users to encrypt title, tags, comment, and duration on a per-activity basis. Default is plaintext (current behavior). Encrypted entries show `[encrypted]` placeholder until user reveals via auth.*

### P6: Encrypt all entry fields — Web (React) ✅

**Plan:** `docs/planning/ENCRYPT_ALL_ENTRY_FIELDS_WEB_PHASE1.md` (61 assertions, 9 groups)
**Completed:** Phases 1-4 complete — all 61 assertions GREEN. Per-field encryption with `[encrypted]` placeholders.

### P7: Encrypt all entry fields — CLI (Python) ✅

**Plan:** `docs/planning/ENCRYPT_ALL_ENTRY_FIELDS_CLI_PHASE1.md` (72 assertions, 9 groups)
**Completed:** Phases 1-4 complete — 72/72 GREEN. 5 Phase-4 improvements: extracted `_decrypt_staging_field()`, cleaned `_apply_entry_encryption()` API, extracted `_toggle_encryption()`, added `_PER_FIELD_ENCRYPTABLE` list, extracted `_verify_content_hash_v030()`.

---

## Summary by Phase

| Phase | Items | Status |
|-------|-------|--------|
| **0** — Doc fixes | I-08, I-10, I-13, I-14, I-15, I-16 (6) | ✅ Complete 2026-07-15 |
| **1** — Staging + E2E | Staging alignment (5 stages) + E2E (5 tests) | ✅ Complete |
| **2** — Low-effort code | I-04, I-05, I-06, I-11, I-02a (5) | ✅ Complete |
| **3** — Encryption gaps | I-03, I-02 (2) | ✅ Complete |
| **4** — Architectural | I-01, I-01a, I-09, I-12 (4) | ✅ Complete |
| **5** — Cross-client | P1, indent=2 (2) | ✅ Complete |
| **6** — CLI polish | P5, P4 (2) | ✅ Complete |
| **7** — Remote sync | P3 (git-based, deferred) | 🔵 Deferred |
| **8** — Per-activity encryption | P6 (Web, 61), P7 (CLI, 72) | ✅ Complete |
| **CCS** — Cross-Client Staging Sync | CCS-1 (Flutter verify), CCS-2 (Web wire), CCS-3 (CLI row store), CCS-4 (E2E testing) | 🔴 🟠 Active |
| **Flutter** — Mobile app | Models (94), Crypto FFI (74), Services (65), Storage (100), Sync Core (106), Screens (109), Ledger Engine (196) — 7 modules, 744 assertions + B-03 (110) + B-04 (56) | ✅ Phases 1-4 complete (~1500 tests) |

**Resolved:** I-07 (format_version in seal) ✅, I-17 (day_hash → block_hash) ✅, I-12 (system architecture doc) ✅ — Canonical Ledger Format, 2026-07-17.

---

## 🚀 Flutter Mobile App (phpoc-flutter/)

*Riverpod + go_router + SQLite (Drift) — 7 modules, all Phases 1-4 complete (747/747 GREEN).*
*Current suite: 1084/1091 GREEN — 7 pre-existing failures below.*

| Module | Assertions | Phase 1 doc |
|--------|-----------|-------------|
| Models | 94 | `docs/planning/flutter/MODELS_PHASE1.md` |
| Crypto FFI | 74 | `docs/planning/flutter/CRYPTO_FFI_PHASE1.md` |
| Services | 65 | `docs/planning/flutter/SERVICES_PHASE1.md` |
| Storage | 100 | `docs/planning/flutter/STORAGE_PHASE1.md` |
| Sync Core | 106 | `docs/planning/flutter/SYNC_CORE_PHASE1.md` |
| Screens | 109 | `docs/planning/flutter/SCREENS_PHASE1.md` |
| Ledger Engine | 196 | `docs/planning/flutter/LEDGER_PHASE1.md` |
| **Total** | **744** | |

**Tech:** Flutter 3.44.6, Dart 3.12.2, Rust crypto core (`phpoc-crypto-core`), Riverpod, go_router, Drift/SQLite, SharedPreferences.

### ✅ Active Issues — All Resolved

*All test failures have been fixed. Only X1 remains as a pre-existing E2E failure tracked in SESSION_HANDOFF.md.*

---

#### ✅ Chain A: Millisecond Collision Flakiness (5 tests, 1 root cause) — FIXED

**Root cause:** `SyncService.capture()` used `DateTime.now().millisecondsSinceEpoch` internally (ms precision only), and `LocalCache.append()` threw on any same-ms collision. Two rapid `capture()` calls in fast test suites hit the same millisecond → flaky failures.

| # | ID | Test | Symptom | Status |
|---|-----|------|---------|--------|
| **F3** | **F3** | `sync_service_test.dart:455` | `Collision detected` — 3 rapid captures | ✅ Fixed |
| **L1** | **L1** | `sync_service_test.dart:735` | `Collision detected` — 2 rapid captures | ✅ Fixed |
| **S4** | **S4** | `sync_service_test.dart:1859` | `Collision detected` — 2 rapid captures | ✅ Fixed |
| **S6** | **S6** | `sync_service_test.dart:1898` | `Collision detected` — 2 rapid captures | ✅ Fixed |
| **S7** | **S7** | `sync_service_test.dart:1921` | `Collision detected` — 3 rapid captures | ✅ Fixed |

**Fix (Option C):** Two-part fix. (A) `SyncService.capture()` now accepts optional `startEpoch` param (matches Python API). (B) `LocalCache.append()` auto-increments on same-ms collision instead of throwing. **Effort:** ~20 min.

**Files:** `lib/data/sync/sync_service.dart`, `lib/data/sync/local_cache.dart`, `test/data/sync/local_cache_test.dart` (B6 updated).

> **Note:** Original BACKLOG entries F-01 (E13) and F-02 (E16) were already GREEN — the `update()` method was correct. The real failures were the collision flakiness above.

---

#### ✅ Chain B: History Screen — Imported Ledger Rendering (3 tests, 1 root cause) — FIXED

**Root cause:** `_selectedCalendarDate` was initialized to today's date in `HistoryScreen.initState()`. `_applyFilters()` filtered all 146 test ledger entries (June 2026) to zero — no Cards rendered.

**Fix:** Removed `_selectedCalendarDate` default → `null`. Toggle-on/toggle-off behavior preserved.

| # | ID | Test | Symptom | Status |
|---|-----|------|---------|--------|
| **F-03** | **G2** | `history_screen_test.dart:394` | `findsAtLeastNWidgets(1)` for Card — zero cards visible | ✅ Fixed |
| F-04 | G3 | `history_screen_test.dart:438` | `findsWidgets` for `'Working on Project Alpha'` | ✅ Fixed (cascaded) |
| F-05 | G4 | `history_screen_test.dart:480` | `findsWidgets` for `'coding'` tag | ✅ Fixed (cascaded) |

**File:** `lib/features/history/history_screen.dart` — removed `_selectedCalendarDate` default from `initState()`.

---

#### ✅ Chain C: Dashboard Validation Gap (1 test) — FIXED (2026-07-28)

**Root cause:** `DashboardScreen` already validates empty titles in `_capture()` (line ~89: `if (title.isEmpty) setState(() => _errorMessage = 'Please enter a task title')`). The test was already GREEN — BACKLOG entry was stale.

| # | ID | Test | Symptom | Status |
|---|-----|------|---------|--------|
| **F-06** | **Dashboard E3** | `dashboard_screen_test.dart:79` | ~~Empty title + tap "Start" → no validation error~~ | ✅ Done (already implemented) |

---

#### 🔗 Chain D: Stale Test Signature (1 test, independent)

**Status:** ✅ Done (2026-07-28) — signature already corrected in both source and test.

| # | ID | Test | Symptom | Priority |
|---|-----|------|---------|----------|
| **F-07** | **local_cache_test** | `local_cache_test.dart:187` | ~~Compilation error: `Too many positional arguments: 1 allowed, but 2 found`~~ | ✅ Done |

---

### Recommended Attack Order

| Order | Chain | Items | Impact | Effort |
|-------|-------|-------|--------|--------|
| ~~1~~ | ~~D~~ | ~~F-07~~ | ~~Stale test signature~~ | ✅ Done |
| ~~2~~ | ~~A~~ | ~~F3/L1/S4/S6/S7~~ | ~~Millisecond collision flakiness~~ | ✅ Done |
| ~~3~~ | ~~B~~ | ~~F-03 → F-05~~ | ~~History screen rendering~~ | ✅ Done |
| ~~4~~ | ~~C~~ | ~~F-06~~ | ~~Dashboard validation gap~~ | ✅ Done |

**All chains resolved.** Only X1 (pre-existing E2E) remains — see SESSION_HANDOFF.md.

## 🟢 Nice-to-Have — Tooling

### SESSION_HANDOFF.md auto-archiver

**Why:** The agent enforces the 100-line limit manually (AGENTS.md preference, 2026-07-04). A script would make this faster and more reliable.

**What:** `scripts/archive_handoff.py` — parses `SESSION_HANDOFF.md`, finds sections with `✅` / `🟢` status markers, moves them to a dated archive file (`docs/planning/archive/SESSION_HISTORY_YYYY-MM-DD.md`), and writes back the trimmed handoff. Invoked by the agent at session closeout.

**Effort:** ~30 min. **Trigger:** When manual archiving friction becomes real. **Next action:** N/A — pick up when needed.

### B-02 ✅: Cross-ledger entry migration

**Flutter Phase 1–4:** ✅ Complete — 79 Flutter assertions → 79 GREEN tests → 5 Phase 4 improvements.
**Web Phase 1–4:** ✅ Complete — 30 assertions → 55 GREEN tests → 7 Phase 4 improvements across 2 files.

**Phase 1:** ✅ Complete — 116 assertions across 13 groups (A–M) covering all three clients.
Blueprint: `docs/planning/B02_CROSS_LEDGER_MIGRATION_PHASE1.md`.

**Why:** A user with two separate ledgers (old and new, different seeds, non-overlapping
activity periods) may want to retire the newer one and consolidate all entries into the
older ledger. Two seeds = two cryptographic domains — chains can't be spliced — but
entries can be decrypted from one, re-encrypted under the other, and committed as new
day blocks.

**Constraints:** All entries in the newer ledger must be chronologically after the older
ledger's last entry (no overlaps). The newer ledger is retired after migration.

The protocol has all the building blocks (two seeds → two `CryptoManager`s, versioned MK
derivation, export/import formats) but no packaged command.

**Deliverable:** `phpoc_cli/import_ledger.py` — `ph import-ledger --seed <seed>` or `--file <path>` command.
Also: `phpoc-web/src/ledger/import_entries.js`, `lib/services/import_service.dart`.

**Effort:** Medium (~1 day). **Depends on:** I-01 (versioned MK) ✅, I-01a (rotation execution) ✅,
I-06 (content_hash required) ✅, I-09 (device attribution) ✅.
**Priority:** 🟢 Low — useful but not protocol-critical; workaround exists via manual export→import→commit.

### Migration: Remove encryption migration code before public launch

**Why:** The encryption migration (`LedgerMigrationService`, settings button) is a
one-time fix for pre-standardization dev ledgers. New users will never need it —
their ledgers are created with canonical encryption from genesis.

**What to remove:**
- `phpoc-flutter/lib/services/ledger_migration_service.dart` (entire file)
- "Migrate Encryption" button in `settings_screen.dart`
- `ledgerMigrationServiceProvider` in `providers.dart`
- This backlog entry

**Effort:** ~10 min. **Trigger:** Before public launch.
**Priority:** 🟢 Low — harmless if left, but clutters the codebase.

---

## ✅ Ledger Auto-Pull on Ownership-Handoff Reauth (ADR-030)

**Plan:** `docs/planning/LEDGER_AUTO_PULL_ON_REAUTH_PLAN.md`
**Status:** ✅ Done — 4-phase TDD complete (2026-08-11).

**Summary:** `test/data/sync/ledger_auto_pull_on_reauth_test.dart` (12 tests: L1–L4) GREEN. Implemented: `pullIfRemoteHasMore` block-count freshness detector; `_reconcileLedgerOnHandoff()` in `checkAndSync` fresh-claim branch (ledger first, best-effort, gated on `ledgerPull`); `commitAndSync` auto-push (`ledgerPush.pushBlocks`) + wipe committed staging rows when `ledgerPush` wired (D11 move; legacy mode keeps rows); `MergeEngine.dropLedgerCommitted` Scenario-5/6 filter; `LedgerEngine.getAllBlocks()`. Phase 4 REFACTOR: extracted shared `ledger_push_service._pushChainPayloads` transport loop (deduped `pushBlocks`/`pushAll`), clarified `dropLedgerCommitted` docs. No new regressions.
**Priority:** 🟠 High — completes the cross-device "see ledger + staging last state after reauth" goal. 🏁 Closed.

---

## 🟡 Wire `dropLedgerCommitted` into handoff reconcile (ADR-030 Scenario-5/6 follow-on)

**Plan:** `docs/planning/SCENARIO56_WIRE_PHASE1.md` (Phase 1 blueprint); `LEDGER_AUTO_PULL_ON_REAUTH_PLAN.md` (Group L3)
**Status:** ✅ Complete — 4-PHASE TDD DONE (2026-08-11): **21/21 tests pass** in `ledger_auto_pull_on_reauth_test.dart`. Implemented real `LedgerEngine.ledgerActivityIds()` (day-entry `data['activity_id']` derivation); wired `_dropSealedUncommitted()` into `SyncService._reconcileAndClaimRowLevel()` after `mergeEntries` — drops UNCOMMITTED sealed rows before write/push, keeps committed display rows, empty-ledger no-op. Phase 4 refactor: `_dropSealedUncommitted` delegates the id-set drop to `MergeEngine.dropLedgerCommitted`; refreshed merge_engine doc note. No regressions. **Validated (2026-08-11):** committed day-block `data` **retains `activity_id`** (entry_id is stripped), so the id-set derives from `getAllBlocks()` — no PHPSPEC format change. **Semantic decision:** drop only **uncommitted** sealed rows.
**Priority:** 🟡 Medium — correctness/subtlety; does not regress current behavior (rows are simply not yet deduplicated against the ledger on a fresh claim).

---

## ✅ Flutter: manual "Sync Staging" does not pull remote rows (F1 read-only fast-path short-circuit)

**Plan:** `docs/planning/flutter/MANUAL_SYNC_PULL_F1_PHASE1.md` (Phase 1 blueprint)
**Status:** ✅ Completed (2026-08-11) — 4-phase TDD done. `sync_screen.dart` `_syncNow()` → `checkAndSync(skipReadOnlyFastPath: true)`. S1(3/3)+S2(3/3, incl. previously-RED S2.2)+S3(3/3) GREEN; regression sweep (row_level, merge_engine, ledger_auto_pull) GREEN; E15 flaky & L2/L3/L4/L6+R5 pre-existing unchanged (verified on baseline).

**What:** The Sync screen's **"Sync Staging"** button calls `sync.checkAndSync()` **without** `skipReadOnlyFastPath`, so the F1 read-only fast path returns `ready` immediately whenever the local device has **no pending uncommitted writes** — it never pulls the remote `staging/blob`. A phone's running activities pushed to the Worker are therefore never fetched by an emulator that has nothing local pending (live-reported bug). The mutation-driven auto-push already passes `skipReadOnlyFastPath: true` (`_runAutoSync`), so the fix is to make the manual trigger do the same.
- **Concretely:** `sync_screen.dart` `_syncNow()` → `checkAndSync(skipReadOnlyFastPath: true)` so it falls through to the cookie/fast-path compare and, when the remote hash differs, to `_reconcileAndClaimRowLevel()`.
- **Blueprinted:** 9 assertions across S1 (service pull into empty local), S2 (button forwards the flag + settled state), S3 (mutation auto-sync / reauth / offline guards).
**Priority:** 🟠 High — breaks the "see the other device's staging" core promise on a steady-state device.

## ✅ Flutter: stage syncing does not trigger after Re-authentication

**Plan:** `docs/planning/flutter/REAUTH_TRIGGERS_STAGE_SYNC_PHASE1.md` (Phase 1 blueprint)
**Status:** ✅ Completed (2026-08-11) — 4-phase TDD done, 6/6 tests in `reauth_triggers_sync_test.dart` GREEN. `unlock_screen.dart` `_triggerSyncAfterReauth()` (fire-and-forget `checkAndSync(skipReadOnlyFastPath: true)`) wired into `_unlock()`/`_biometricUnlock()`. No regressions.

**What:** After a successful re-authentication via the **Unlock screen**, the stage syncing workflow does **not** trigger. `_unlock()`/`_biometricUnlock()` call `reauthenticate()`/`unlockWithBiometric()` then `goToReady()`, but never invoke `checkAndSync()` — so a freshly-unlocked device shows stale local staging until the user taps "Sync Staging" or makes a mutation. Debug-first confirmed `masterKeyCached = true` yet `checkAndSyncCalls = 0`. The CLI already re-syncs after re-auth (`_rebuild_after_reauth`).
- **Concretely:** `unlock_screen.dart` `_unlock()` and `_biometricUnlock()` fire `unawaited(sync.checkAndSync(skipReadOnlyFastPath: true))` after auth success, before `goToReady()`. Safe on local-only (`transport == null` → `ready`); on a transport it runs the ADR-030 handoff reconcile (ledger + staging pull).
- **Blueprinted:** 6 assertions across U1 (passphrase unlock → sync + forced flag + fire-and-forget), U2 (biometric parity), U3 (failed-auth no-sync / no-transport no-op).
**Priority:** 🟠 High — a device that just unlocked must see the other device's staging + latest ledger immediately.

## 🟡 Flutter: periodic staging auto-sync timer (time-based drift detection)

**Plan:** `docs/planning/flutter/PERIODIC_AUTO_SYNC_TIMER_PHASE1.md` (Phase 1 blueprint)
**Status:** ✅ 4-Phase TDD COMPLETE + LIVE WIRED (2026-08-19) — 11/11 GREEN; Phase 4 REFACTOR done; new `PeriodicSyncCoordinator` + `periodicSyncCoordinatorProvider` wired into `PhpocApp` (18/18 GREEN incl. C=6, C-IT=1).

**What:** Live-verified gap (2026-08-13) — a device sitting idle on the Dashboard performs **no**
time-based poll, so remote staging drift is only noticed on a manual Sync/Commit, a local mutation, or
a remount/unlock. The phone's running activity reached the emulator DB via the Worker only after the
emulator app was remounted; while idle the Dashboard kept showing "No activities yet".
- **Concretely:** (A) `SyncService.startPeriodicSync(interval)` / `stopPeriodicSync()` — recurring
  `Timer` whose tick runs fire-and-forget `checkAndSync(skipReadOnlyFastPath: true)` (forces F1 so the
  cheap cookie/hash-index compare detects drift; D15 no-transport & D14 pre-auth are safe no-ops);
  `_isSyncing` guard prevents overlap with the mutation-driven `_doPush`; cancel in `dispose`;
  idempotent start. (B) `PeriodicSyncOrchestrator` + app-root coordinator that starts on AppPhase
  `ready` entry and stops on leaving `ready`.
- **Blueprinted:** 11 assertions across P (8 timer-core) and W (3 phase-wiring).
**Priority:** 🟡 Medium — cross-device freshness while idle (the "other device's activity appears"
promise on a steady-state device).
