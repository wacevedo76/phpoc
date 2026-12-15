# PH Ledger — Session Handoff

> **Agent:** On first read, run `git log --oneline -5 && echo "---changed-files---" && git diff --stat HEAD~2` to load recent context.
> Before making edits, consult the Documentation Impact Contract in root `AGENTS.md`.
> For architectural decisions, read `docs/design/TOP_LEVEL_DIRECTIVES.md` first (D1–D11).
>
> **⚠️ Git operations require user approval.** Never run `git commit`/`git push` automatically. Ask first.
>
> **Full issue queue:** `docs/planning/BACKLOG.md`
> **Security/compat findings (SR-01…SR-09):** `docs/design/flaws/ISSUES_TO_ADDRESS.md` §Security & Compatibility Review Findings — one lifecycle doc per finding in `docs/design/flaws/`
> **Completed milestones (archived):** `docs/planning/archive/` (…2026-08-29, **2026-10-08**)
> **⚠️ Do NOT run `node --test` over the whole `phpoc-web/test/` dir** (71-min hang): `c2_live_rekey.mjs`/`c2_cli_rekey_verify.mjs` are stdin-driven Python subprocess helpers, `c2_fixture_gen.mjs` is a CLI generator. Run Node tests individually (`node test/<name>.mjs`) + `npx vitest run` for `.test.mjs` components.

## 🎯 ACTIVE INVESTIGATION — pick up here (cross-client ledger stale-detection)

User requested an architectural/functional change **before** the SESSION_HANDOFF/BACKLOG issues: a mechanism to detect + reconcile local↔remote ledger state so the ledger stops going stale when switching CLI/Web/Flutter clients. **No code written yet — findings only.**

- **Finding:** the state-check mechanism **already exists** — the plaintext `ledger/hash_index.json` (+ `.sha256`, array of block seals). `compare_hash_indexes` (Python `domain/ledger/remote_sync.py`, Web `phpoc-web/src/sync/hash_index.js`) already returns `none/linear_remote/linear_local/divergent/genesis_mismatch`.
- **Gap:** Flutter's freshness check is length-only (misses same-length divergence); Web's handoff pull is length-gated; no unified cross-client "check state" primitive.
- **Full findings + 5 open clarifying questions + recommended direction:** `docs/planning/CROSS_CLIENT_LEDGER_STATE_CHECK_PLAN.md` ← **read first**.
- **Next step:** get answers to the 5 questions (or proceed with the recommended direction), then read `docs/design/TOP_LEVEL_DIRECTIVES.md` (D1–D11) before any code change.

## Current State
- **Branch:** `security_fixes` (== `main` @ `0d15223`; `Flutter-features_and_ux` fast-forward-merged into `main`, both pushed to origin)
- **✅ SR-01 auth-tag fail-closed — COMPLETE (4-phase TDD):** Phases 1–4 done. Fail-closed implemented + refactored in `security/crypto.py` (raise `ValueError`), `phpoc-crypto-core/src/aes_ctr.rs` (`Err(CryptoError::AuthTagMismatch)` + constant-time `ring::constant_time` tag compare), `phpoc-flutter/lib/core/crypto/crypto_service.dart` (throw `CryptoException` + `_concat` helper). Full suites green (Python 2766/2sk, Rust 82, Flutter 2210/4sk). Flaw doc marked FIXED; BACKLOG next → SR-04.
- **✅ SR-06 + SR-08 genesis correctness — COMPLETE (4-phase TDD, 2026-12-14):** `docs/planning/SR06_SR08_GENESIS_PARITY_PHASE1.md` (54 assertions, groups A–G) + `phpoc-flutter/test/services/sr06_sr08_genesis_parity_test.dart` GREEN `+54`. Canonical nested-`identity` genesis (option (c) device identity secret, per-user-salt `recovery_seed_enc`, `identity_secret_enc_fallback`), `date`-sealed, full sealed map persisted in `data_enc`; SR-08 `prev_hash` rewrite removed. **Phase 4 (REFACTOR) complete:** extracted `CryptoService.generateIdentitySecret()` (pure-Dart + native mirror; native uses pure-Dart secure random, NOT the 23 FFI functions) replacing the `deriveMasterKey(generateSeed())` idiom, and `helpers.dart hexToSecret` (inverse of `secretToHex`) replacing the local `_hexToRaw` bridge in onboarding; +4 Group S tests in `helpers_test.dart` + H6/H7 in `crypto_service_test.dart`. Full suite `+2284 ~4`; `flutter analyze` 0 errors. Unblocks SR-04 Group D + SR-03 + CLI restore WI-3.
- **✅ SR-04 PDK salt divergence — COMPLETE (4-phase TDD, core 2026-12-10 + Flutter Group D 2026-12-14):** per-user salt (`SHA-256(identity_pub_key)[:16]`) converged on Web/Python/docs + Flutter crypto primitive **and** Flutter runtime wiring (Group D). Flutter `lib/core/crypto/pdk_helpers.dart` (`identityPubKeyFromGenesisMap`/`identityPubKeyFromGenesisDataEnc`/`candidatePdks`/`preferredPdk`) wired into `auth_service`/`onboarding_service`/`rekey_service` (per-user salt first, fixed-salt D8 fallback). `sr04_group_d_wiring_test.dart` 32/32 GREEN; full suite `+2316 ~4`; `flutter analyze` 0 errors. Unblocks SR-03.
- **ADR-034 P2 mutation-flow wiring — COMPLETE (4-phase TDD, committed):** Phase 3 (GREEN) `fb48737` + Phase 4 (REFACTOR) `537c5c6`. All 28 assertions (F1–F24 + H1–H4) GREEN. Next ADR-034 phases deferred: P3 read-flow hash gate, P4 polling removal + hash unification, P5 live Worker CAS E2E (⚠️ overlaps SR-05). Blueprint `docs/planning/STAGING_MUTATION_WIRING_PHASE1.md`.
- **Test creds:** `TEST_CREDENTIALS.md` (gitignored) — canonical source for Worker URL / API key / test ledger.

## Immediate Next Steps 🎯
- **✅ SR-04 Group D wiring — COMPLETE (4-phase TDD, 2026-12-14):** `docs/planning/flutter/SR04_GROUP_D_WIRING_PHASE1.md` (30 blueprint + 2 refactor assertions, groups G–M) + `phpoc-flutter/test/services/sr04_group_d_wiring_test.dart` 32/32 GREEN. `pdk_helpers.dart` (`identityPubKeyFromGenesisMap`/`identityPubKeyFromGenesisDataEnc`/`candidatePdks`/`preferredPdk`) wired into `auth_service`/`onboarding_service`/`rekey_service` (per-user salt first, fixed-salt D8 fallback). Full suite `+2316 ~4`; `flutter analyze` 0 errors. **Next: SR-03 (Web raw-seed storage), then CLI restore WI-3.**
- **🟢 SR-03 — Web raw recovery seed in IndexedDB (`phpoc_seed`) + debug `console.log`:** blueprint may be written now, but implementation waits on SR-06/SR-08 + SR-04 Group D (WASM `authenticate()` ignores the passphrase — seed *is* the MK). Call sites in `DevModeContext.jsx` (~lines 41/502/625).
- **🟢 SR-04 PDK salt divergence — COMPLETE (core 2026-12-10 + Flutter Group D 2026-12-14):** Web `CryptoService.derivePdkSalt`/`derivePdkWithSalt` (WASM `derive_pdk_with_salt`) wired into `chain.js`/`reauth.js`/`export_auth.js`/`rekey_service.js`; Flutter `CryptoService.derivePdkSalt`/`derivePdkWithSalt` (pointycastle) golden-verified; Python `derive_pdk_salt` 64-char-hex validation; PHPSPEC §2.1 + `phpoc-flutter/AGENTS.md` invariant fixed. Phase 4 extracted shared `phpoc-web/src/crypto/pdk.js` (`identityPubKeyFromGenesis`/`candidatePdks`/`preferredPdk`). **✅ Flutter Group D runtime wiring COMPLETE (2026-12-14):** `lib/core/crypto/pdk_helpers.dart` wired into `auth_service`/`onboarding_service`/`rekey_service` (per-user salt first, fixed-salt D8 fallback); 32/32 GREEN. Flaw doc 🟢 FIXED; BACKLOG next → SR-03.
- **🔜 ADR-034 P3 read-flow hash gate** (group G: `check_and_sync`/`_fastPath*` — equal → skip blob; different → pull+merge; missing → full pull+merge) — next ADR-034 phase after P2 mutation-flow wiring (COMPLETE, committed `537c5c6`). Then P4 polling removal + hash unification, P5 live Worker CAS E2E (⚠️ overlaps SR-05).
- **🔜 CLI restore-from-cloud ↔ Flutter parity — Phase 1 DONE (blueprint):** `docs/planning/CLI_RESTORE_CLOUD_FLUTTER_PARITY_PHASE1.md` (29 assertions, groups A/C/D/E; WI-1 validation, WI-2 fail-open+`RestoreResult`, WI-3 genesis-preservation **decision-gated**, WI-4 device identity). Next: resolve WI-3 (option (a) Flutter-style vault-seed — needs ADR vs (b) keep re-seal), then Phase 2 (RED) for WI-1 → WI-2 → WI-4. ⚠️ WI-3 relates to SR-06/SR-08 (genesis) + SR-04 (PDK salt on restore).
- **🔜 Commonplace web port — Slice 6 (shared key-rotation, hard-only) — Flutter Phase 2 (RED):** define the 48 hard-only assertions as tests. Blueprint `docs/planning/flutter/COMMONPLACE_BOOK_KEY_ROTATION_PHASE1.md`.

## Known Issues (merged with SR-01…SR-08 security/compat findings)
Security findings confirmed 2026-11-16 (external LLM review, source-level). Details in `docs/design/flaws/SR-*.md`.

- **🟢 SR-01 — auth-tag fallthrough (FIXED, 4-phase TDD complete):** all three `decrypt()` impls fail closed on tag mismatch. Was: tampered ciphertext returned silently. `docs/design/flaws/SR-01_AUTH_TAG_FALLTHROUGH.md`.
- **🟠 SR-02 — per-field encryption collapses to one boolean:** Flutter encrypts all of title/tags/comment when any one is selected; selected fields stay plaintext in local staging until commit.
- **🟠 Seed & key-derivation hygiene (SR-03 + SR-04 + pre-existing leak):**
  - SR-03 — Web persists raw recovery seed in IndexedDB (`phpoc_seed`) + debug `console.log`; WASM `authenticate()` ignores passphrase so the stored seed *is* the MK.
  - SR-04 — PDK salt diverges (Python per-user `SHA-256(identity_pub_key)[:16]` vs Web/Flutter fixed `"session-salt"`). 🟢 **Fixed (2026-12-14):** Web/Python/docs + Flutter crypto primitive AND Flutter auth/rekey/vault runtime wiring (Group D) converged — `pdk_helpers.dart` per-user salt first + fixed-salt D8 fallback. SR-03 now unblocked (Web derives per-user salt).
  - 🔴 Pre-existing credential leak (git history only — working tree neutralized): seed/passphrase/API-key/worker-url hardcoded in `onboarding_screen.dart:205-208` + `diag_verify.dart:19` (commits `a5b124e`/`08235f8`); history rewrite is user-initiated; only C-2 seed re-key truly nullifies the leaked seed.
- **🟠 Worker hardening (SR-05 + SR-07 + J6–J10):**
  - SR-05 — remote staging writes lack atomic CAS (`If-Match` not honored/absent from CORS); cookie/`updated_at` guards are non-atomic read-check-then-write races.
  - SR-07 — Worker fails **open** when `PHPOC_API_KEY` unset (auth check skipped → all storage routes world-accessible).
  - Live J6–J10 Worker CAS E2E deferred — needs `npx wrangler deploy -c wrangler.testing.toml` + `PHPOC_API_KEY` (wrangler not logged in).
- **🟢 Flutter genesis correctness (SR-06 + SR-08) — FIXED (2026-12-14, 4-phase TDD):**
  - SR-06 — genesis seal now agrees with stored `data_enc`: canonical nested-`identity` genesis (device identity secret, per-user-salt seed enc, `identity_secret_enc_fallback`), `date`-sealed, full sealed map persisted; `chain.dart buildGenesisBlock` unified into the single constructor.
  - SR-08 — day-block-1 `prev_hash` rewrite removed; `buildGenesisBlock` refuses non-empty chains.
- **🟡 SR-09 (filed 2026-12-10) — legacy short-format decrypt heuristic is non-deterministic (~4%):** Rust/Flutter short path disambiguates keys via `int.parse`/`parse::<i64>()`, which returns mk[:16] garbage when a 1-byte plaintext happens to decode to a digit (flaky F1). Python short path uses canonical key only (divergence). Tracked in `docs/design/flaws/SR-09_LEGACY_SHORT_DECRYPT_HEURISTIC.md`.
- **⚠️ Test pollution (pre-existing):** `phpoc-flutter/test/services/c2_cross_client_verify_test.dart` B6 writes `testdata/c2_flutter_rekeyed_wire.json` on every run, and `CryptoService.encrypt()` uses a random salt/nonce → the fixture's `*_enc` fields + entry/day hashes change every run. `git checkout -- testdata/c2_flutter_rekeyed_wire.json` after a full `flutter test` before committing (reverted 2026-12-14).
- **OPEN (data recovery):** Aug 13–14 2026 activities missing from remote ledger + web History (9 committed activities in phone blocks 132–135, dropped in earlier phone repair; survive only in `/tmp/phpoc_phone_backup/pre_repair_20260814_124924/phpoc.db` staging `committed=1`). Needs re-commit from that backup.
- **Web `History.jsx` defaults `filterDate` to today** (Flutter fixed its equivalent — see archive 2026-10-08). Divergence flagged for user decision.

## Flutter Mobile App
- **Flutter:** 3.44.6 (stable) | **Emulator:** `pixel_6_avg` (API 35, x86_64)
- **Tech stack:** Riverpod + go_router + SQLite + SharedPreferences + flutter_secure_storage
- **Test creds:** `TEST_CREDENTIALS.md` (gitignored)
- **Cross-client sync reference:** `docs/reference/CROSS_CLIENT_STAGE_SYNCING_REFERENCE.md` §12
- **Live debug visibility:** phone `RFCW50FZQPJ` debuggable (DB dump `run-as com.phpoc.phpoc_flutter cat app_flutter/phpoc.db`); emulator `emulator-5554` also debug.
