# SR-04 PDK Salt Divergence — Test Exploration (Phase 1)
> **Plan:** `docs/design/flaws/SR-04_PDK_SALT_DIVERGENCE.md`
> **Purpose:** Blueprint of all needed test assertions before writing any test code.
> **Status:** 🔜 Phase 1 (test exploration)
> **Next Phase:** Phase 2 (RED: test definition)

## Architecture Overview

**The flaw.** The PDK (passphrase-derived key) that encrypts/decrypts the recovery
seed must be derived with a **per-user salt** so a seed encrypted on one client can
be restored on another. Python already does this correctly; Web and Flutter do not.

- **Canonical salt** = `SHA-256(identity_pub_key hex string)[:16]` (16 bytes / 32 hex chars).
- **Canonical PDK** = `PBKDF2-HMAC-SHA256(passphrase, per_user_salt, 600_000, 32)` (64 hex chars).

**What is already correct (reference — do not change):**

| Client | State |
|---|---|
| **Python** | `security/auth.py::derive_pdk_salt(identity_pub_key)` = `sha256(pub_key.encode())[:16]`; `get_pdk_salt_from_genesis()` reads `ledger[0]["identity"]["identity_pub_key"]`, falls back to `b"session-salt"`. **Correct — the reference.** |
| **Rust core** | `key_derivation.rs::derive_pdk_with_salt(salt, iterations)` + const `PDK_SALT` exist; exposed via `wasm.rs` + `frb.rs`. |
| **Flutter FFI** | `frb_generated.dart::derivePdkWithSalt` + `crypto_service_native.dart::derivePdkWithSalt` already exist but are **unused** by the main auth path. |

**What diverges (needs fixing):**

| Client | Gap |
|---|---|
| **Web JS** | `src/crypto/index.js` `CryptoService` exposes only `derivePdk` (fixed salt). The WASM binding `derive_pdk_with_salt` is **not wrapped**. No `derivePdkSalt` helper. Auth flows (`sync/reauth.js::performReauth`, `services/export_auth.js`, `services/rekey_service.js`, `ledger/chain.js` genesis) all use fixed-salt `derivePdk`. |
| **Flutter pure-Dart** | `lib/core/crypto/crypto_service.dart::derivePdk` hardcodes `const salt = 'session-salt'`. No `derivePdkSalt` / `derivePdkWithSalt`. `services/auth_service.dart` (`unlock`/`reauthenticate`/`exportSeed`/`changePassphrase`), `onboarding_service.dart`, `rekey_service.dart` all use fixed-salt `derivePdk`. |
| **Spec** | `docs/spec/PHPSPEC.md` §2.1 diagram still shows `"session-salt"`; §2.4 already specifies the per-user salt (contradiction). |
| **AGENTS invariant** | `phpoc-flutter/AGENTS.md` codifies `derivePdk` salt as canonical `session-salt` "do not break". |

**Salt derivation is a pure function of the stored `identity_pub_key` string.** The
salt operation (`SHA-256(hex_string)[:16]`) is identical across clients; it hashes
whatever 64-char hex string is stored as `identity_pub_key`, so it does **not**
depend on the separate `identity_pub_key` raw-bytes-vs-hex-string divergence
(tracked independently in `C2_IDENTITY_PUB_KEY_RAW_BYTES_PHASE1.md`).

## Design Considerations

1. **Source of `identity_pub_key` at auth time.** Web already stores it in the
   genesis block (`chain.js` → `identity.identity_pub_key`); `performReauth` must
   read it from `LOCAL_LEDGER_BLOCKS` genesis (or a small dedicated storage key).
   Flutter's own genesis `data_enc` is the flat `{"seed": ...}` shape and has **no**
   identity; the per-user-salt path is therefore only exercised when `identity_pub_key`
   is available (import/restore of a CLI/Web ledger), with fixed-salt fallback otherwise.
2. **Flutter CREATE direction.** Generating an `identity_pub_key` at onboarding is a
   separate gap (identity-minting, tracked outside SR-04). SR-04 delivers the crypto
   primitive + auth wiring that **uses** a per-user salt whenever a pub key is present,
   and the restore/import path that **reads** the pub key from an imported genesis.
3. **Backward compatibility.** Existing fixed-salt ledgers must still unlock. The
   per-user-salt path is taken when a pub key is present; otherwise `derivePdk`
   (fixed `"session-salt"`) remains the legacy fallback. Web refreshes its passphrase
   tokens to the per-user salt on a successful legacy-salt auth.
4. **Scope boundary.** SR-04 establishes the consistent PDK. SR-03 (Web stores the
   seed raw in IndexedDB) and Flutter's identity-minting are downstream/adjacent and
   out of scope here.

## Golden Vectors

For `identity_pub_key = 9a2db2e2e7c0a2f3e4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7`
and `passphrase = "correct horse battery staple"`:

| Value | Hex |
|---|---|
| per-user salt (16 B) | `9232354e851f7db6627e264442b4b88d` |
| PDK (600_000 iters) | `ce7186deb63fe6d1d6cb6cfd8f5e03b2caa11173a641508e5fd678f30376a469` |
| fixed-salt PDK (600_000) | `5d9acc361b2b22172564f6bd9f4e686aaf08a72afa6a840a10f16101fbea6c5b` |

## Test Groups

### Group A: Per-user salt derivation primitive — 6 tests
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| A1 | `derivePdkSalt(identityPubKey)` returns SHA-256(hex-string)[:16] as 32-char lowercase hex in Python `derive_pdk_salt`, Web `derivePdkSalt`, Flutter `derivePdkSalt` | The salt derivation primitive exists identically on all three clients | Without a shared primitive, cross-client salt parity cannot be guaranteed |
| A2 | Deterministic — same `identity_pub_key` → byte-identical salt across all three clients | Salt is a pure function of the pub key | Restore must reproduce the same salt the creator used |
| A3 | Distinct `identity_pub_key`s → distinct salts | Per-user isolation | Two users must never share a salt (defeats the purpose) |
| A4 | Salt is exactly 16 bytes (32 hex chars) | PBKDF2 salt length contract | Python uses `digest()[:16]`; a longer/shorter salt breaks PBKDF2 parity |
| A5 | Golden vector: pub key `9a2db2e2…` → `9232354e851f7db6627e264442b4b88d` | Byte-exact match to `hashlib.sha256(pub_key.encode()).digest()[:16].hex()` | Locks the derivation to the Python reference, preventing drift |
| A6 | Empty/non-hex pub key throws (Python `ValueError`, Web/Flutter `CryptoException`/`Error`) | Input validation | Fail fast on malformed identity rather than deriving a wrong salt |

### Group B: Per-user PDK derivation (`derivePdkWithSalt`) — 7 tests
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| B1 | Web `CryptoService.derivePdkWithSalt(passphrase, saltHex, iterations)` exists, returns 64-char hex | Wire the WASM `derive_pdk_with_salt` binding through the JS wrapper | The Rust binding is present but unreachable from auth flows |
| B2 | Flutter `CryptoService.derivePdkWithSalt(passphrase, saltHex, iterations)` exists (pure Dart), returns 64-char hex | Pure-Dart equivalent of the native `derivePdkWithSalt` | The main auth path uses the pure-Dart service, not the FFI shim |
| B3 | Golden vector: passphrase `correct horse battery staple` + salt `9232354e…` + 600000 → `ce7186de…` | Byte-exact match to Python `PBKDF2_HMAC_SHA256` | Cross-client PDK parity is the entire point of SR-04 |
| B4 | Legacy 100000-iteration variant matches Python | Iteration-count support | `key_version`/legacy paths still need lower-cost derivation |
| B5 | Per-user-salt PDK ≠ fixed-salt `derivePdk` PDK (golden `ce7186de…` vs `5d9acc36…`) | The two derivations diverge | Confirms the fix actually changes the key (not a no-op) |
| B6 | Salt must be exactly 32 hex chars (16 bytes); invalid length throws | Salt length validation | PBKDF2 with a truncated/wrong-length salt silently breaks restore |
| B7 | Salt must be valid hex; invalid hex throws | Salt format validation | Prevents garbage salts from producing a silently-wrong PDK |

### Group C: Web auth-flow wiring — 8 tests
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| C1 | `crypto/index.js` gains `derivePdkSalt` + `derivePdkWithSalt` (wraps WASM `derive_pdk_with_salt`) | Expose the per-user-salt primitive | Prerequisite for all Web auth flows |
| C2 | `ledger/chain.js` genesis build encrypts `recovery_seed_enc` with a per-user-salt PDK (salt from `identityPubKey(identitySecret)`) | Web-created seeds become cross-client restorable | Today Web genesis seeds are encrypted under the fixed salt → CLI/Flutter cannot decrypt |
| C3 | `rekey_service.js` re-encrypts `recovery_seed_enc` under the per-user salt (reads genesis `identity.identity_pub_key`) | Re-key preserves cross-client restorability | Re-key must not silently revert to the fixed salt |
| C4 | `performReauth` derives the per-user salt from the stored genesis `identity_pub_key` and verifies `phpoc_passphrase_hash`/`phpoc_pdk_token` under it | Auth verification uses the same salt that protects the seed | A salt mismatch would reject a correct passphrase on a restored ledger |
| C5 | `performReauth` falls back to fixed-salt `derivePdk` when no `identity_pub_key` is present | Backward compatibility | Pre-fix ledgers have no pub key to salt from |
| C6 | `export_auth.js` uses the per-user-salt PDK (parity with `performReauth`) | Seed-export path converged | Both read paths must agree on the PDK or export breaks |
| C7 | `performReauth` transparently refreshes passphrase tokens under the per-user salt after a legacy-salt auth success | Transparent upgrade | Migrates old ledgers to the per-user salt without user friction |
| C8 | A pre-fix (fixed-salt `recovery_seed_enc` + tokens) ledger still authenticates on Web | No regression for existing users | The fix must not lock existing users out |

### Group D: Flutter auth-flow wiring — 8 tests
> ✅ **DONE (2026-12-14)** — re-scoped into the child blueprint `docs/planning/flutter/SR04_GROUP_D_WIRING_PHASE1.md` (30 blueprint + 2 refactor assertions, groups G–M); `pdk_helpers.dart` wired into `auth_service`/`onboarding_service`/`rekey_service`. See the flaw doc for resolution.
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| D1 | `CryptoService.derivePdkSalt(String identityPubKey)` added (pure Dart) — SHA-256(hex string)[:16] | Salt primitive on Flutter | Mirrors Group A |
| D2 | `CryptoService.derivePdkWithSalt(passphrase, saltHex, iterations)` added (pure Dart) | PDK primitive on Flutter | Mirrors Group B |
| D3 | `AuthService.unlock`/`reauthenticate` derive per-user salt from genesis `identity_pub_key` when available and use `derivePdkWithSalt`; else fall back to `derivePdk` | Restore of a CLI/Web seed works on Flutter | Today Flutter always uses the fixed salt → cross-client restore breaks |
| D4 | `AuthService.exportSeed` uses the per-user-salt path + fallback | Seed-export path converged | Must match the unlock/reauthenticate path |
| D5 | `AuthService.changePassphrase` re-encrypts the seed with the per-user-salt PDK + fallback | Passphrase change stays cross-client | Re-encrypting under the fixed salt would orphan a restored ledger |
| D6 | `OnboardingService` import/restore persists `identity_pub_key` (new seam) and uses per-user-salt PDK when present | Flutter captures the pub key needed for future auth | Without persisting the pub key, every subsequent unlock falls back to fixed salt |
| D7 | `RekeyService.rekey` uses the per-user-salt PDK for the new seed envelope when pub key present | Re-key preserves cross-client restorability | Mirrors Web C3 |
| D8 | A fixed-salt vault/genesis seed still unlocks | Backward compatibility | Existing Flutter ledgers must not be locked out |

### Group E: Cross-client restore parity (hermetic) — 6 tests
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| E1 | A seed encrypted by Python under the per-user salt decrypts in Web (same pub key + passphrase) | CLI → Web restore | The primary SR-04 reproduction case |
| E2 | A seed encrypted by Python under the per-user salt decrypts in Flutter | CLI → Flutter restore | The second SR-04 reproduction case |
| E3 | A seed encrypted by Web under the per-user salt decrypts in Python | Web → CLI restore | Symmetric direction proof |
| E4 | A seed encrypted by Flutter under the per-user salt decrypts in Python | Flutter → CLI restore | Symmetric direction proof |
| E5 | A fixed-salt legacy seed decrypts in all three clients | Backward compatibility | Old ledgers must still restore |
| E6 | Salt + PDK golden vectors byte-identical across all three clients | Cross-client crypto invariant | Locks the whole derivation chain to one source of truth |

### Group F: Documentation — 5 tests
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| F1 | `PHPSPEC.md` §2.1 diagram shows the per-user salt (no fixed `"session-salt"`) | Spec accuracy | The spec is the wire-format contract; a wrong diagram misleads implementers |
| F2 | `PHPSPEC.md` §2.4 remains the authoritative salt rule (no contradiction with §2.1) | Spec consistency | Two contradicting sections caused this divergence |
| F3 | `phpoc-flutter/AGENTS.md` invariant updated: per-user salt is canonical; fixed `"session-salt"` is legacy fallback only | Remove the "do not break" trap | The invariant actively instructs future work to preserve the bug |
| F4 | `docs/design/flaws/SR-04_PDK_SALT_DIVERGENCE.md` status advanced | Flaw tracking | The flaw doc owns the issue lifecycle |
| F5 | `docs/planning/BACKLOG.md` next-action updated | Backlog hygiene | SR-04 blocks SR-03; completion must unblock it |

## Summary

- **Total assertions: 40** (Group A 6 · B 7 · C 8 · D 8 · E 6 · F 5)
- **Cross-cutting primitive (A/B):** `derivePdkSalt` + `derivePdkWithSalt` on Web + Flutter, byte-identical to Python.
- **Wiring (C/D):** Web (`performReauth`/`export_auth`/`rekey_service`/`chain.js`) and Flutter (`auth_service`/`onboarding`/`rekey_service`) derive the per-user salt from `identity_pub_key` when present, falling back to fixed salt.
- **Parity (E):** hermetic cross-client seed-restore matrix in both directions + backward-compat + golden vectors.
- **Docs (F):** PHPSPEC §2.1 + the Flutter AGENTS invariant corrected.
