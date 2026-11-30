# PH Ledger — Session Handoff

> **Agent:** On first read, run `git log --oneline -5 && echo "---changed-files---" && git diff --stat HEAD~2` to load recent context.
> Before making edits, consult the Documentation Impact Contract in root `AGENTS.md`.
> For architectural decisions, read `docs/design/TOP_LEVEL_DIRECTIVES.md` first (D1–D11).
>
> **⚠️ Git operations require user approval.** Never run `git commit`/`git push` automatically. Ask first.
>
> **Full issue queue:** `docs/planning/BACKLOG.md`
> **Completed milestones (archived):** `docs/planning/archive/` (…2026-08-29, **2026-10-08**)
> **⚠️ Do NOT run `node --test` over the whole `phpoc-web/test/` dir** (71-min hang): `c2_live_rekey.mjs`/`c2_cli_rekey_verify.mjs` are stdin-driven Python subprocess helpers, `c2_fixture_gen.mjs` is a CLI generator. Run Node tests individually (`node test/<name>.mjs`) + `npx vitest run` for `.test.mjs` components.

## Current State
- **Branch:** `Flutter-features_and_ux` · last commit `2aa0ba1` (ADR-034 P2 mutation flow — Phase 2 RED)
- **ACTIVE — ADR-034 P2 mutation-flow wiring, Phase 3 (GREEN) DONE (uncommitted):** all 28 assertions (F1–F24 + H1–H4) GREEN — Python 11/11 · Web 9/9 · Flutter 8/8; full regressions clean (Python 2759/2skip · Web vitest 181/1skip + sync suites · Flutter 2208/4skip). Next: Phase 4 (REFACTOR). Changed: Python `domain/staging/service.py`, Web `phpoc-web/src/sync/sync.js`, Flutter `sync_service.dart`/`device_cookie.dart`/`onboarding_service.dart` + `sync_service_row_level_test.dart` + 6 `testdata/c2_*` fixtures (churn to review before commit).
- **Test creds:** `TEST_CREDENTIALS.md` (gitignored) — canonical source for Worker URL / API key / test ledger.

## Immediate Next Steps 🎯
- **🎯 ADR-034 P2 mutation flow — Phase 4 (REFACTOR):** resolve the 4 Phase-3 review points (Web bare `Date.now()` vs Python/Flutter monotonic `creation_time` guard; Python private `_generate_specifier()` vs Flutter public `generateSpecifier()`; verify fast-path DS5 hash semantics; investigate `testdata/c2_*` ciphertext churn). Then DOX pass + ask user before committing. Blueprint `docs/planning/STAGING_MUTATION_WIRING_PHASE1.md`.
- **🔜 CLI restore-from-cloud ↔ Flutter parity — Phase 1 DONE (blueprint):** `docs/planning/CLI_RESTORE_CLOUD_FLUTTER_PARITY_PHASE1.md` (29 assertions, groups A/C/D/E; WI-1 validation, WI-2 fail-open+`RestoreResult`, WI-3 genesis-preservation **decision-gated**, WI-4 device identity — already minted, just guarantee fail-open). Next: resolve WI-3 (option (a) Flutter-style vault-seed — needs ADR vs (b) keep re-seal), then Phase 2 (RED) for WI-1 → WI-2 → WI-4.
- **🔜 Commonplace web port — Slice 6 (shared key-rotation, hard-only) — Flutter Phase 2 (RED):** define the 48 hard-only assertions as tests. Blueprint `docs/planning/flutter/COMMONPLACE_BOOK_KEY_ROTATION_PHASE1.md`.

## Known Issues
- **OPEN: Aug 13–14 2026 activities missing from remote ledger + web History** (9 committed activities in phone blocks 132–135, dropped during earlier phone repair; survive only in `/tmp/phpoc_phone_backup/pre_repair_20260814_124924/phpoc.db` staging table `committed=1`). Recovery needs re-commit from that backup — not fixable in web History.
- **🔴 Pre-existing credential leak (git history only — working tree neutralized):** personal seed/passphrase/API-key/worker-url hardcoded in `onboarding_screen.dart:205-208` + `diag_verify.dart:19` (commits `a5b124e`/`08235f8`). Working tree fixed (creds → gitignored `TEST_CREDENTIALS.md`). History rewrite is user-initiated; only a C-2 seed re-key truly nullifies the leaked seed.
- **Live J6–J10 Worker CAS E2E deferred** — needs `npx wrangler deploy -c wrangler.testing.toml` + `PHPOC_API_KEY` (wrangler not logged in).
- **Web `History.jsx` defaults `filterDate` to today** (Flutter fixed its equivalent — see archive 2026-10-08). Divergence flagged for user decision.

## Flutter Mobile App
- **Flutter:** 3.44.6 (stable) | **Emulator:** `pixel_6_avg` (API 35, x86_64)
- **Tech stack:** Riverpod + go_router + SQLite + SharedPreferences + flutter_secure_storage
- **Test creds:** `TEST_CREDENTIALS.md` (gitignored)
- **Cross-client sync reference:** `docs/reference/CROSS_CLIENT_STAGE_SYNCING_REFERENCE.md` §12
- **Live debug visibility:** phone `RFCW50FZQPJ` debuggable (DB dump `run-as com.phpoc.phpoc_flutter cat app_flutter/phpoc.db`); emulator `emulator-5554` also debug.
