# SR-04 — PDK Salt Derivation Diverges Across Clients

> **Status:** 🟢 FIXED (2026-12-14, 4-phase TDD: `docs/planning/SR04_PDK_SALT_DIVERGENCE_PHASE1.md` + `docs/planning/flutter/SR04_GROUP_D_WIRING_PHASE1.md`) — Web/Python/docs + Flutter crypto primitive **and** Flutter auth/rekey/vault runtime wiring all converged on the per-user salt (see Resolution)
> **Severity:** 🟠 High
> **Category:** `cross-client` · `key-derivation`
> **Confirmed:** 2026-11-16 (source-level review against codebase)
> **Source:** External LLM security/compatibility review, independently confirmed

## Summary

The PDK (passphrase-derived key) salt contract is inconsistent across clients.
Python derives a **per-user salt** from the identity public key, while Flutter and
Web still derive with the **fixed `"session-salt"`**. The format spec contradicts
itself on this point.

## What breaks

- A recovery seed re-encrypted by Python (per-user salt) cannot be decrypted by
  Flutter or Web (fixed salt) — breaking cross-client restore.
- The `phpoc-flutter/AGENTS.md` codifies the fixed `"session-salt"` as a
  "do not break" cross-client invariant, so the divergence is actively maintained
  rather than a one-off oversight.
- The spec's key-hierarchy overview (§2.1, line 150) still shows
  `PBKDF2-HMAC-SHA256(passphrase, "session-salt", …)` while §2.4 specifies the
  per-user salt — an internal doc inconsistency that misleads implementers.

## Where documented

- `security/auth.py` — per-user salt `SHA-256(identity_pub_key_hex.encode())[:16]`,
  fixed-salt fallback, and `_upgrade_seed_to_new_salt()` migration (Python side
  is correct).
- `phpoc-flutter/lib/core/crypto/crypto_service.dart` — `derivePdk()` hardcodes
  `const salt = 'session-salt'`; `auth_service.dart` `unlock()`/`reauthenticate()`/
  `exportSeed()` all call it.
- `phpoc-web/src/crypto/index.js` — `derivePdk()` → WASM `derive_pdk` →
  `PDK_SALT = b"session-salt"`.
- `phpoc-crypto-core/src/key_derivation.rs` — `derive_pdk_with_salt` exists but is
  **not** exposed in the JS `CryptoService` wrapper and **not** wired into any web
  auth path.
- `docs/spec/PHPSPEC.md` §2.1 (line 150) vs §2.4 (lines 207–243).
- `phpoc-flutter/AGENTS.md` — lists `session-salt` as a canonical invariant.

## Required to fix

- ✅ Converge all three clients on the per-user salt (`SHA-256(identity_pub_key)[:16]`).
- ✅ Expose and wire `derive_pdk_with_salt` (Rust/WASM → Web `CryptoService`) and add
  a per-user-salt path in Flutter (`derivePdkSalt`/`derivePdkWithSalt` crypto primitive).
- ✅ Fix the PHPSPEC §2.1 diagram and remove the contradictory "do not break"
  invariant from `phpoc-flutter/AGENTS.md`.
- ✅ Flutter auth/rekey/vault wiring (Group D): `auth_service`/`onboarding_service`/
  `rekey_service` now derive the PDK from the persisted genesis `identity_pub_key`
  (per-user salt first, fixed `"session-salt"` fallback) via shared
  `lib/core/crypto/pdk_helpers.dart` (`identityPubKeyFromGenesisMap`/
  `identityPubKeyFromGenesisDataEnc`/`candidatePdks`/`preferredPdk`).

## Estimated effort

Medium — touches crypto core (Rust/WASM/FRB), Flutter `crypto_service`/`auth_service`,
Web `crypto/index.js`, plus spec and AGENTS.md. Needs a cross-client re-key/restore
test to prove parity.

## Dependencies

- **Blocks** `SR-03`'s proper fix (encrypted-seed storage needs a consistent PDK).

## Exploration log

Remediated via 4-phase TDD (2026-12-10):

- **Phase 1** — blueprint of 40 assertions (Group A 6 · B 7 · C 8 · D 8 · E 6 · F 5) across Python/Web/Flutter/docs.
- **Phase 2 (RED)** — Python 14 pass / 1 fail; Web 3 pass / 14 fail; Flutter 2 pass / 12 fail; docs 1 pass / 2 fail.
- **Phase 3 (GREEN)** —
  - Web: `CryptoService.derivePdkSalt`/`derivePdkWithSalt` (WASM `derive_pdk_with_salt`), wired into `chain.js`, `reauth.js`, `export_auth.js`, `rekey_service.js` (per-user salt first, fixed-salt legacy fallback).
  - Flutter: `CryptoService.derivePdkSalt`/`derivePdkWithSalt` (pointycastle PBKDF2) — golden vectors byte-identical.
  - Python: added 64-char-hex validation to `security/auth.py::derive_pdk_salt` (A6).
  - Docs: PHPSPEC §2.1 diagram + `phpoc-flutter/AGENTS.md` invariant corrected.
- **Phase 4 (REFACTOR)** — extracted shared `phpoc-web/src/crypto/pdk.js` (`identityPubKeyFromGenesis`/`candidatePdks`/`preferredPdk`), deduping the 3× inlined per-user-salt PDK + genesis pub-key extraction across `reauth.js`/`export_auth.js`/`rekey_service.js`; no behavior change (per-user salt first, legacy fixed-salt fallback). Web suites re-verified GREEN.

## Resolution

Resolved. The PDK salt contract now converges on the per-user salt on all three clients:

- **Web** — full runtime wiring (genesis build, re-auth, export, re-key) derives the per-user salt from `identity_pub_key`, with legacy fixed-salt fallback for pre-migration ledgers.
- **Python** — already correct (per-user salt + fixed-salt fallback); added fail-fast 64-char-hex validation.
- **Flutter** — `CryptoService.derivePdkSalt`/`derivePdkWithSalt` primitives added and golden-verified, **and** the runtime wiring (Group D, 2026-12-14) now converges `auth_service`/`onboarding_service`/`rekey_service` on the per-user salt via `lib/core/crypto/pdk_helpers.dart` (mirror of Web `pdk.js`), reading the pub key from the persisted genesis `identity.identity_pub_key` and falling back to the fixed `"session-salt"` for legacy ledgers (D8). 32/32 Group D wiring tests GREEN (30 blueprint + 2 refactor), full Flutter suite `+2316 ~4`, `flutter analyze` 0 errors.
