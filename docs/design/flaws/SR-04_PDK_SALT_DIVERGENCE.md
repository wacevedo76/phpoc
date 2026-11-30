# SR-04 — PDK Salt Derivation Diverges Across Clients

> **Status:** 🟠 OPEN (unresolved)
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

- Converge all three clients on the per-user salt (`SHA-256(identity_pub_key)[:16]`).
- Expose and wire `derive_pdk_with_salt` (Rust/WASM) and add a per-user-salt path
  in Flutter.
- Fix the PHPSPEC §2.1 diagram and remove the contradictory "do not break"
  invariant from `phpoc-flutter/AGENTS.md`.

## Estimated effort

Medium — touches crypto core (Rust/WASM/FRB), Flutter `crypto_service`/`auth_service`,
Web `crypto/index.js`, plus spec and AGENTS.md. Needs a cross-client re-key/restore
test to prove parity.

## Dependencies

- **Blocks** `SR-03`'s proper fix (encrypted-seed storage needs a consistent PDK).

## Exploration log

_(to be filled during remediation)_

## Resolution

_(to be filled when resolved)_
