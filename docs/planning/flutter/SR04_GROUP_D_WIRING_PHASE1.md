# SR-04 Group D Wiring (Flutter runtime per-user-salt PDK) — Test Exploration (Phase 1)

> **Plan:** `docs/design/flaws/SR-04_PDK_SALT_DIVERGENCE.md` (Resolution §"Remaining")
> **Parent blueprint:** `docs/planning/SR04_PDK_SALT_DIVERGENCE_PHASE1.md` (Groups A–F; this doc re-scopes the deferred **Group D** runtime wiring)
> **Purpose:** Blueprint of all needed test assertions before writing any test code.
> **Status:** ✅ Phase 1+2+3+4 complete (test exploration + RED + GREEN + REFACTOR)
> **Next Phase:** DONE

## Scope

SR-04 is **partially resolved**: the per-user-salt crypto primitives are already
done and golden-verified on all three clients (Group A `derivePdkSalt`, Group B
`derivePdkWithSalt`, Web Group C wiring, Python already correct). The **only
remaining gap** is Flutter's *runtime* wiring — `AuthService` / `OnboardingService`
/ `RekeyService` still call the fixed-salt `derivePdk` at runtime, so a seed
encrypted by Python/Web under the per-user salt cannot be decrypted on Flutter,
and Flutter-written seed envelopes are not cross-client restorable.

This blueprint covers the deferred **Group D** assertions (original D1–D8), with
D1/D2 already GREEN (primitives) and D3–D8 re-expanded into a runnable, focused
set below.

**This cycle does NOT touch:** the crypto primitives, Web, Python, or docs (all
done). It also does not re-litigate SR-03 (Web raw-seed storage) or Flutter
identity-minting (both adjacent, out of scope).

## Architecture Overview

Canonical salt/PDK contract (all clients):

```
salt = SHA-256(identity_pub_key hex STRING, UTF-8)[:16]   (16 bytes / 32 hex)
PDK  = PBKDF2-HMAC-SHA256(passphrase, salt, 600_000, 32)  (64 hex; legacy 100_000)
fixed = PBKDF2-HMAC-SHA256(passphrase, b"session-salt", 600_000, 32)  (legacy fallback)
```

**Current Flutter state (post SR-06/SR-08):**

| Store | Location | Salt used to encrypt the seed |
|---|---|---|
| **Genesis** `identity.recovery_seed_enc` | `blocks.data_enc` → `identity.recovery_seed_enc` | ✅ **per-user** (SR-06 already fixed this) |
| **Vault** `_phpoc_meta.recovery_seed_enc` | `AppDatabase` `_phpoc_meta` KV | ❌ **fixed** `"session-salt"` (`_storeSeedInVault`) |

**Auth read path** (`AuthService._readEncryptedSeed`): vault **first**, then the
legacy flat genesis `{"seed": …}` field as fallback. The canonical nested
`identity.recovery_seed_enc` is **never** read by auth — the vault's fixed-salt
seed is always what unlocks.

**The fix (mirrors Web `src/crypto/pdk.js`):**

1. A shared **candidate-PDK helper** (`identityPubKeyFromGenesis` + `candidatePdks`
   + `preferredPdk`) so all three services derive the per-user PDK when a pub key
   is present, falling back to the fixed-salt PDK (D8 backward compat).
2. `_storeSeedInVault` writes the vault seed under the **per-user** salt (using the
   same `identity_pub_key` the genesis carries).
3. `AuthService` (unlock/reauthenticate/exportSeed/changePassphrase) and
   `RekeyService.rekey` derive candidate PDKs and try them in order (per-user →
   fixed), so both new (per-user) and legacy (fixed) envelopes decrypt.

**Source of `identity_pub_key` at auth time:** the persisted genesis block's
`data_enc` → nested `identity.identity_pub_key` (canonical, SR-06). Legacy flat
genesis carries no pub key → null → fixed-salt fallback.

## Design Considerations

1. **Pub key is key-independent.** `identity_pub_key` is derived from the
   device identity secret, not the master key, and is preserved across re-key
   (`RekeyService._rekeyGenesis` keeps it). It is therefore stable to salt from.
2. **Vault/genesis salt must agree.** The vault seed and the genesis
   `identity.recovery_seed_enc` must both encrypt under the *same* per-user salt,
   or the vault-first auth path and the genesis fallback disagree. `_postImportSetup`
   must therefore derive/read the pub key **before** writing the vault seed, and
   hand it to both `_storeSeedInVault` and `_buildAndPersistGenesis`.
3. **Ordering in `_postImportSetup`.** Currently `_storeSeedInVault` runs before
   `_buildAndPersistGenesis`. The fix determines `identity_pub_key` first:
   - `keepExistingGenesis` + genesis present → read pub key from the preserved genesis.
   - fresh create/import → generate identity secret + pub key once, then use for both.
4. **Candidate decrypt loop.** A wrong-salt PDK fails the auth tag (CryptoException)
   or produces a non-32-byte seed. The loop must try the next candidate on failure
   and only throw `AuthException` when **all** candidates fail (mirrors Web).
5. **Backward compatibility (D8).** Legacy fixed-salt vault/genesis seeds must still
   unlock. `candidatePdks` always appends the fixed-salt PDK last; `preferredPdk`
   prefers per-user but never fails to return the fixed-salt PDK when a pub key is
   absent.

## Golden Vectors

`identity_pub_key = 9a2db2e2e7c0a2f3e4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7`,
`passphrase = "correct horse battery staple"`:

| Value | Hex |
|---|---|
| per-user salt (16 B) | `9232354e851f7db6627e264442b4b88d` |
| per-user PDK (600 K) | `ce7186deb63fe6d1d6cb6cfd8f5e03b2caa11173a641508e5fd678f30376a469` |
| fixed-salt PDK (600 K) | `5d9acc361b2b22172564f6bd9f4e686aaf08a72afa6a840a10f16101fbea6c5b` |

Seed fixture: `QkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkI=` (32 bytes of 0x42).

## Test Groups

### Group G: Shared per-user-salt PDK helpers — 7 tests

Mirrors Web `pdk.js`. New pure helper module (`lib/core/crypto/pdk_helpers.dart`).

| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| G1 | `identityPubKeyFromGenesisMap(genesis)` extracts `identity.identity_pub_key` from a canonical nested-identity genesis map | The pub-key source for auth | SR-06 persists the pub key nested; auth must read it to salt |
| G2 | `identityPubKeyFromGenesisMap` returns null for a legacy flat genesis (`{"seed": …}` with no `identity`) | Backward-compat signal | No pub key ⇒ fixed-salt fallback (D8) |
| G3 | `identityPubKeyFromGenesisMap` returns a top-level `identity_pub_key` when present (legacy alt shape) | Defensive read | Some legacy genesis carried a top-level pub key |
| G4 | `candidatePdks(crypto, passphrase, iters, pubKey)` returns `[perUser, fixed]` in that order when a pub key is present | Candidate ordering contract | Per-user first (canonical), fixed last (fallback) |
| G5 | `candidatePdks(…, null)` returns `[fixed]` only | No pub key ⇒ fixed only | Pre-fix ledgers have no pub key to salt from |
| G6 | `candidatePdks` swallows a malformed pub key and returns `[fixed]` only (no throw) | Defensive fallback | Garbage pub key must not crash auth |
| G7 | `preferredPdk` returns the per-user PDK when a pub key is present, else the fixed PDK | Write-path contract | Envelopes are written with the canonical salt when possible |

### Group H: AuthService unlock/reauthenticate (D3, D8) — 6 tests

| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| H1 | `unlock` decrypts a vault seed encrypted under the **per-user** salt (pub key in genesis) | CLI/Web-created seed unlocks on Flutter | Today Flutter derives fixed salt → cross-client restore breaks |
| H2 | `reauthenticate` decrypts a per-user-salt vault seed and caches MK | Re-auth path converged | Must match unlock's salt derivation |
| H3 | `unlock` still decrypts a **fixed-salt** vault seed (no pub key) | D8 backward compat | Existing Flutter ledgers must not lock out |
| H4 | `unlock` with a pub key present but a **fixed-salt** seed still succeeds (falls back to fixed candidate) | Candidate fallback | A pub key present ≠ the envelope was written per-user (mixed ledgers) |
| H5 | `unlock` wrong passphrase throws `AuthException` (per-user path) | Fail closed | Wrong passphrase must not silently unlock |
| H6 | `unlock` reads the pub key from the persisted genesis `identity.identity_pub_key` (not the vault) | Salt source correctness | The pub key lives in genesis, not the vault |

### Group I: AuthService exportSeed (D4) — 3 tests

| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| I1 | `exportSeed` decrypts a per-user-salt vault seed and returns the plaintext seed base64 | Export path converged | Must agree with unlock/reauthenticate |
| I2 | `exportSeed` fixed-salt fallback still works | D8 backward compat | Legacy ledgers still export |
| I3 | `exportSeed` wrong passphrase throws `AuthException` | Fail closed | Export must not leak seed on wrong passphrase |

### Group J: AuthService changePassphrase (D5) — 4 tests

| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| J1 | `changePassphrase` re-encrypts the vault seed under the **per-user** salt (new passphrase, pub key present) | Passphrase change stays cross-client | Fixed-salt re-encryption would orphan a restored ledger |
| J2 | after `changePassphrase`, `unlock(newPassphrase)` succeeds (per-user path) | Round-trip | New envelope must be decryptable with the same salt rule |
| J3 | after `changePassphrase`, `unlock(oldPassphrase)` throws | Old passphrase invalidated | The old PDK must no longer decrypt |
| J4 | legacy fixed-salt chain: `changePassphrase` upgrades the envelope to per-user salt when a pub key is present | Transparent upgrade | Migrates old ledgers without user friction (mirrors Web C7) |

### Group K: OnboardingService vault/genesis salt parity (D6) — 4 tests

| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| K1 | `createNewLedger`/`importFromSeed` writes the vault seed decryptable with `derivePdkWithSalt(passphrase, derivePdkSalt(pubKey))` (NOT `derivePdk`) | Vault written under per-user salt | The vault is the primary auth source and must be cross-client |
| K2 | the vault salt's `identity_pub_key` equals the genesis `identity.identity_pub_key` | Single source of truth | Vault and genesis must agree on the salt |
| K3 | import with `keepExistingGenesis` reads the preserved genesis pub key and salts the vault from it | Restore captures the pub key | Without reading it, a restored CLI/Web ledger falls back to fixed salt |
| K4 | import with **no** pub key (legacy) writes the vault under fixed salt (fallback) | D8 backward compat | No pub key ⇒ fixed salt, still unlocks |

### Group L: RekeyService per-user-salt re-key (D7) — 3 tests

| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| L1 | `rekey` encrypts the new seed envelope (genesis `identity.recovery_seed_enc` + vault) under the **per-user** salt when a pub key is present | Re-key preserves cross-client restorability | Mirrors Web C3 |
| L2 | `rekey` preserves the genesis `identity_pub_key` across the re-key (key-independent) | Salt stability | The pub key must not change on re-key or future auth salts drift |
| L3 | legacy fixed-salt chain re-key still succeeds | D8 backward compat | Existing ledgers can still rotate their seed |

### Group M: Cross-client hermetic parity (E2/E5 subset) — 3 tests

| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| M1 | a seed encrypted under the per-user PDK (golden `ce7186de…`) decrypts via the Flutter auth path | CLI → Flutter restore | The primary SR-04 reproduction case, now end-to-end on Flutter |
| M2 | a Flutter-written vault seed is decryptable by `derivePdkWithSalt(passphrase, derivePdkSalt(pubKey))` byte-for-byte matching Python | Flutter → CLI restore | Proves Flutter envelopes are cross-client |
| M3 | a fixed-salt legacy seed (`derivePdk`) still decrypts via the Flutter auth path | E5 backward compat | Old ledgers must still restore |

## Summary

- **Total assertions: 30** (G 7 · H 6 · I 3 · J 4 · K 4 · L 3 · M 3)
- **Shared helper (G):** `identityPubKeyFromGenesisMap` + `candidatePdks` + `preferredPdk`, pure and golden-verified against Web `pdk.js`.
- **Wiring (H/I/J/K/L):** `AuthService` + `OnboardingService` + `RekeyService` derive the per-user salt from the persisted genesis `identity_pub_key`, falling back to fixed `"session-salt"` (D8).
- **Parity (M):** hermetic CLI↔Flutter seed restore in both directions + legacy backward compat.

## Phase 2 (RED) — complete

- **Test file:** `phpoc-flutter/test/services/sr04_group_d_wiring_test.dart` (30 tests, groups G–M).
- **RED confirmed:** 22 new-behavior tests fail (G1–G7, H1/H2/H6, I1, J1–J4, K1–K3, L1/L2, M1/M2); 8 backward-compat regression guards pass (H3/H4/H5, I2/I3, K4, L3, M3).
- Group G tests target stubbed `identityPubKeyFromGenesisMap`/`candidatePdks`/`preferredPdk` (throw `UnimplementedError`); Phase 3 replaces the stubs with `lib/core/crypto/pdk_helpers.dart`.
- `flutter analyze test/services/sr04_group_d_wiring_test.dart` → 0 issues.

## Phase 3 (GREEN) — complete

- **New module `lib/core/crypto/pdk_helpers.dart`** (mirror of Web `pdk.js`): `identityPubKeyFromGenesisMap`, `candidatePdks` (per-user first → fixed fallback), `preferredPdk`.
- **`auth_service.dart`:** `unlock`/`reauthenticate`/`exportSeed`/`changePassphrase` now derive candidate PDKs and try them in order (per-user → fixed) via `_decryptSeedCandidates`; `changePassphrase` re-encrypts under `preferredPdk`.
- **`onboarding_service.dart`:** `_postImportSetup` determines `identity_pub_key` FIRST (preserved genesis → read pub key; fresh create/import → mint identity secret + pub key once), then hands it to both `_storeSeedInVault` (per-user salt) and `_buildAndPersistGenesis` so vault and genesis agree.
- **`rekey_service.dart`:** `rekey` re-encrypts the seed envelope under `preferredPdk` (per-user when the genesis carries a pub key).
- **Legacy test-suite updates to canonical behavior:** `onboarding_service_test.dart` L7/L8, `sr06_sr08_genesis_parity_test.dart` E6, `c2_cross_client_verify_test.dart` B3 now assert per-user-salt decryption.
- **Result:** 30/30 GREEN; full Flutter suite `+2314 ~4`; `flutter analyze` 0 errors.

## Phase 4 (REFACTOR) — complete

- Extracted `identityPubKeyFromGenesisDataEnc` into `pdk_helpers.dart` to dedupe the 3× base64→utf8→json decode repeated across `auth_service`/`onboarding_service`/`rekey_service` `_readIdentityPubKey` helpers.
- Added G8/G9 refactor tests for `identityPubKeyFromGenesisDataEnc` (decode + malformed/legacy input).
- Updated stale header/Group-G comments (removed the Phase 2 RED "stubs throw UnimplementedError" note).
- **Result:** 32/32 GREEN; full Flutter suite `+2316 ~4`; `flutter analyze` 0 errors.
