# SR-03 — Web Persists the Raw Recovery Seed in IndexedDB

> **Status:** 🟠 OPEN (unresolved)
> **Severity:** 🟠 High
> **Category:** `key-hygiene` · `secret-at-rest`
> **Confirmed:** 2026-11-16 (source-level review against codebase)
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

_(to be filled during remediation)_

## Resolution

_(to be filled when resolved)_
