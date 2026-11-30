# PH Ledger — Session Handoff

> **Agent:** On first read, run `git log --oneline -5 && echo "---changed-files---" && git diff --stat HEAD~2` to load recent context.
> Before making edits, consult the Documentation Impact Contract in root `AGENTS.md`.
> For architectural decisions, read `docs/design/TOP_LEVEL_DIRECTIVES.md` first (D1–D11).
>
> **⚠️ Git operations require user approval.** Never run `git commit`/`git push` automatically. Ask first.
>
> **Full issue queue:** `docs/planning/BACKLOG.md`
> **Security/compat findings (SR-01…SR-08):** `docs/design/flaws/ISSUES_TO_ADDRESS.md` §Security & Compatibility Review Findings — one lifecycle doc per finding in `docs/design/flaws/`
> **Completed milestones (archived):** `docs/planning/archive/` (…2026-08-29, **2026-10-08**)
> **⚠️ Do NOT run `node --test` over the whole `phpoc-web/test/` dir** (71-min hang): `c2_live_rekey.mjs`/`c2_cli_rekey_verify.mjs` are stdin-driven Python subprocess helpers, `c2_fixture_gen.mjs` is a CLI generator. Run Node tests individually (`node test/<name>.mjs`) + `npx vitest run` for `.test.mjs` components.

## Current State
- **Branch:** `Flutter-features_and_ux` · last commit `a91fa24` (docs: SR findings + CLI restore parity blueprint + Flutter entry sort)
- **ACTIVE — ADR-034 P2 mutation-flow wiring:** Phase 3 (GREEN) **committed** (`fb48737`) — all 28 assertions (F1–F24 + H1–H4) GREEN (Python 11/11 · Web 9/9 · Flutter 8/8); full regressions clean. Next: **Phase 4 (REFACTOR)**. Blueprint `docs/planning/STAGING_MUTATION_WIRING_PHASE1.md`.
- **Test creds:** `TEST_CREDENTIALS.md` (gitignored) — canonical source for Worker URL / API key / test ledger.

## Immediate Next Steps 🎯
- **🎯 ADR-034 P2 mutation flow — Phase 4 (REFACTOR):** resolve the 4 Phase-3 review points (Web bare `Date.now()` vs Python/Flutter monotonic `creation_time` guard; Python private `_generate_specifier()` vs Flutter public `generateSpecifier()`; verify fast-path DS5 hash semantics; investigate `testdata/c2_*` ciphertext churn). Then DOX pass + ask user before committing. ⚠️ overlaps SR-05 (Worker atomic-CAS gap that ADR-034's `seq`/CAS only partially covers).
- **🔜 CLI restore-from-cloud ↔ Flutter parity — Phase 1 DONE (blueprint):** `docs/planning/CLI_RESTORE_CLOUD_FLUTTER_PARITY_PHASE1.md` (29 assertions, groups A/C/D/E; WI-1 validation, WI-2 fail-open+`RestoreResult`, WI-3 genesis-preservation **decision-gated**, WI-4 device identity). Next: resolve WI-3 (option (a) Flutter-style vault-seed — needs ADR vs (b) keep re-seal), then Phase 2 (RED) for WI-1 → WI-2 → WI-4. ⚠️ WI-3 relates to SR-06/SR-08 (genesis) + SR-04 (PDK salt on restore).
- **🔜 Commonplace web port — Slice 6 (shared key-rotation, hard-only) — Flutter Phase 2 (RED):** define the 48 hard-only assertions as tests. Blueprint `docs/planning/flutter/COMMONPLACE_BOOK_KEY_ROTATION_PHASE1.md`.

## Known Issues (merged with SR-01…SR-08 security/compat findings)
Security findings confirmed 2026-11-16 (external LLM review, source-level). Details in `docs/design/flaws/SR-*.md`.

- **🔴 SR-01 — auth-tag fallthrough:** all three `decrypt()` impls (Python/Rust/Flutter) treat a tag mismatch as "legacy untagged" and decrypt unauthenticated — tampered ciphertext returns silently. Breaks authenticated encryption on every client. **Top priority.**
- **🟠 SR-02 — per-field encryption collapses to one boolean:** Flutter encrypts all of title/tags/comment when any one is selected; selected fields stay plaintext in local staging until commit.
- **🟠 Seed & key-derivation hygiene (SR-03 + SR-04 + pre-existing leak):**
  - SR-03 — Web persists raw recovery seed in IndexedDB (`phpoc_seed`) + debug `console.log`; WASM `authenticate()` ignores passphrase so the stored seed *is* the MK.
  - SR-04 — PDK salt diverges (Python per-user `SHA-256(identity_pub_key)[:16]` vs Web/Flutter fixed `"session-salt"`); breaks cross-client restore. **Blocks SR-03's proper fix.**
  - 🔴 Pre-existing credential leak (git history only — working tree neutralized): seed/passphrase/API-key/worker-url hardcoded in `onboarding_screen.dart:205-208` + `diag_verify.dart:19` (commits `a5b124e`/`08235f8`); history rewrite is user-initiated; only C-2 seed re-key truly nullifies the leaked seed.
- **🟠 Worker hardening (SR-05 + SR-07 + J6–J10):**
  - SR-05 — remote staging writes lack atomic CAS (`If-Match` not honored/absent from CORS); cookie/`updated_at` guards are non-atomic read-check-then-write races.
  - SR-07 — Worker fails **open** when `PHPOC_API_KEY` unset (auth check skipped → all storage routes world-accessible).
  - Live J6–J10 Worker CAS E2E deferred — needs `npx wrangler deploy -c wrangler.testing.toml` + `PHPOC_API_KEY` (wrangler not logged in).
- **🟠 Flutter genesis correctness (SR-06 + SR-08):**
  - SR-06 — genesis seal computed over a map incl. `date`, but `data_enc` stores only `{"seed":…}` → export→verify fails and `identity` is unrecoverable; two divergent genesis constructors.
  - SR-08 — genesis replacement rewires day-block-1 `prev_hash` without re-sealing (latent: all callers pass `keepExistingGenesis: true`).
- **OPEN (data recovery):** Aug 13–14 2026 activities missing from remote ledger + web History (9 committed activities in phone blocks 132–135, dropped in earlier phone repair; survive only in `/tmp/phpoc_phone_backup/pre_repair_20260814_124924/phpoc.db` staging `committed=1`). Needs re-commit from that backup.
- **Web `History.jsx` defaults `filterDate` to today** (Flutter fixed its equivalent — see archive 2026-10-08). Divergence flagged for user decision.

## Flutter Mobile App
- **Flutter:** 3.44.6 (stable) | **Emulator:** `pixel_6_avg` (API 35, x86_64)
- **Tech stack:** Riverpod + go_router + SQLite + SharedPreferences + flutter_secure_storage
- **Test creds:** `TEST_CREDENTIALS.md` (gitignored)
- **Cross-client sync reference:** `docs/reference/CROSS_CLIENT_STAGE_SYNCING_REFERENCE.md` §12
- **Live debug visibility:** phone `RFCW50FZQPJ` debuggable (DB dump `run-as com.phpoc.phpoc_flutter cat app_flutter/phpoc.db`); emulator `emulator-5554` also debug.
