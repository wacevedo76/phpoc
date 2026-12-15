# SR-03 — Web Persists the Raw Recovery Seed in IndexedDB

> **Status:** 🟢 FIXED
> **Severity:** 🟠 High
> **Category:** `key-hygiene` · `secret-at-rest`
> **Confirmed:** 2026-11-16 (source-level review against codebase)
> **Fixed:** 2026-12-15 (4-phase TDD: RED → GREEN → REFACTOR)
> **Source:** External LLM security/compatibility review, independently confirmed

## Summary

The web client stores the **raw recovery seed** in IndexedDB under the key
`phpoc_seed`, and reads it back during login to derive the Master Key. Because
the WASM `authenticate()` ignores the passphrase and derives the MK directly from
the seed (for `key_version == 0`), the stored seed **is** the decryption key.

## What breaks

- Any XSS or script with IndexedDB access can read `phpoc_seed` and recover the
  full Master Key directly — no passphrase needed.
- The seed is deliberately persisted in recoverable form, which defeats the
  "something you know" protection of the passphrase for the seed→MK derivation.
- A debug-only block additionally logs the raw seed:
  `console.log('phpoc_seed:', await storage.get('phpoc_seed'))` (line ~672).

## Where documented

- `phpoc-web/src/context/DevModeContext.jsx` — `const STORED_SEED_KEY = 'phpoc_seed'`
  (line ~41).
- `phpoc-web/src/context/DevModeContext.jsx` (line ~625) —
  `await storage.set(STORED_SEED_KEY, seed)` during account creation.
- `phpoc-web/src/context/DevModeContext.jsx` (line ~502) —
  `const seed = await storage.get(STORED_SEED_KEY)` during login.
- `phpoc-crypto-core/src/wasm.rs` — `authenticate()` derives MK from seed and
  ignores the passphrase (key_version 0).

## Required to fix

- Stop persisting the raw seed. Store only a PDK-encrypted seed (the genesis
  `recovery_seed_enc` / seed vault already holds the encrypted form), and require
  the passphrase to derive the PDK on unlock.
- Remove the debug `console.log` of the seed.

## Estimated effort

Medium — touches web onboarding/login flow, the WASM `authenticate` contract, and
the existing seed-vault read path; requires care to not regress cross-client
recovery.

## Dependencies

- Related to `SR-04` (PDK derivation) — the encrypted-seed path depends on the
  PDK salt convention being consistent.

## Exploration log

_(filled during remediation)_

## Resolution

Fixed via 4-phase TDD (blueprint `docs/planning/SR03_WEB_SEED_STORAGE_PHASE1.md`, 40 assertions Groups A–F).

The raw `phpoc_seed` IndexedDB key is gone. The recovery seed now lives only inside the
genesis block's `identity.recovery_seed_enc` envelope (PDK-encrypted at creation time).

- **New** `phpoc-web/src/crypto/seed_vault.js` — `seedEnvelopeFromGenesis()` /
  `recoverSeedFromGenesis()` / `recoverSeedAndMasterKey()`: fail-closed decrypt of the
  genesis envelope (per-user salt first, legacy fixed-salt fallback). A wrong passphrase
  yields a wrong PDK ⇒ `crypto.decrypt()` throws ⇒ `Incorrect passphrase.` — the raw seed
  is never recovered, let alone written, for a wrong passphrase.
- **`export_auth.js`** / **`reauth.js`** / **`rekey_service.js`** / **`DevModeContext.jsx`**
  no longer read or write `phpoc_seed`; login/reauth/export/re-key all recover the seed
  from the genesis envelope and derive the MK fresh.
- **Debug log removed** — `console.log('phpoc_seed:', …)` replaced.
- **Phase 4 refactor** — extracted shared `passphrase_tokens.js` (`storePassphraseTokens`)
  and `pdk.js` `PBKDF2_ITERATIONS` to dedupe 6 inlined token/iteration copies.

Verification (all GREEN): 43 SR-03 assertions (12 seed_vault + 6 export + 12 reauth + 7
rekey + 6 raw-seed-removal) + migrated legacy suites (`sr04_pdk_salt_divergence` 17,
`reauth_logic` 22, `reauth_genesis_mismatch` 48, `export_passphrase_validation` 44) +
18 targeted regression suites. Static invariant scan (`sr03_raw_seed_removal_test.mjs`)
confirms no raw-seed read/write or debug log remains in `src/`.
