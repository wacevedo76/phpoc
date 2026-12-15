# SR-03 — Web Raw Recovery Seed in IndexedDB (Phase 1)

> **Plan:** `docs/design/flaws/SR-03_WEB_SEED_INDEXEDDB.md` (🟠 High, `key-hygiene` / `secret-at-rest`)
> **Purpose:** Blueprint of all needed test assertions before writing any test code.
> **Status:** 🔜 Phase 1 (test exploration)
> **Next Phase:** Phase 2 (RED: test definition)

## Problem (restated)

The web client persists the **raw recovery seed** in IndexedDB under `phpoc_seed`
and reads it back on login to derive the Master Key. Because the WASM
`authenticate()` ignores the passphrase and derives the MK directly from the
seed (`derive_master_key(seed)`), the stored seed **is** the decryption key —
any script with IndexedDB access recovers the full MK without a passphrase.
A debug-only block additionally `console.log`s the raw seed.

## Required fix (from the flaw doc)

- **Stop persisting the raw seed.** Store only the PDK-encrypted seed. The
  genesis block already carries the encrypted form
  (`ledger:blocks[0].identity.recovery_seed_enc` — encrypted with the
  per-user-salt PDK via `chain.js buildGenesisBlock`). On unlock, derive the
  PDK from the passphrase, decrypt the envelope, recover the seed, then derive
  the MK.
- **Require the passphrase on unlock** — wrong passphrase ⇒ wrong PDK ⇒
  decrypt fails (SR-01 fail-closed auth-tag) ⇒ "Incorrect passphrase".
- **Remove the debug `console.log` of the seed.**

## Architecture Overview

| Module | Role | Change |
|--------|------|--------|
| `phpoc-web/src/crypto/seed_vault.js` | **NEW** — recover the seed from the genesis `recovery_seed_enc` envelope via PDK | add |
| `phpoc-web/src/crypto/pdk.js` | existing `identityPubKeyFromGenesis` / `candidatePdks` / `preferredPdk` (SR-04) | reuse (import) |
| `phpoc-web/src/crypto/index.js` | `CryptoService`: `derivePdkSalt`, `derivePdkWithSalt`, `decrypt` (fail-closed), `deriveMasterKey`, `authenticate` | no change |
| `phpoc-web/src/context/DevModeContext.jsx` | onboarding/login/import/connect flows; raw `STORED_SEED_KEY='phpoc_seed'` + debug log | remove raw key read/write |
| `phpoc-web/src/services/export_auth.js` | reads `SEED_KEY='phpoc_seed'` | recover from genesis |
| `phpoc-web/src/sync/reauth.js` | reads `phpoc_seed` | recover from genesis |
| `phpoc-web/src/services/rekey_service.js` | reads/writes `STORED_SEED_KEY` | recover from genesis; stop raw write |
| `phpoc-web/src/ledger/chain.js` | `buildGenesisBlock` already writes `identity.recovery_seed_enc` (per-user salt) | no change |

### Seed recovery flow (canonical)

```
recoverSeedFromGenesis(crypto, passphrase, genesisBlock, iterations=600000):
    envelope = seedEnvelopeFromGenesis(genesisBlock)      # { identityPubKey, recoverySeedEnc }
    if !envelope → throw "No recovery seed envelope found."
    for pdk of candidatePdks(crypto, passphrase, iterations, envelope.identityPubKey):
        try seed = crypto.decrypt(envelope.recoverySeedEnc, pdk)   # fail-closed on wrong key
        catch → continue
        if seed looks valid (deriveMasterKey succeeds → 64-hex MK) → return { seed, pdk }
    throw "Incorrect passphrase."
```

Because `candidatePdks` already tries the per-user salt first and the legacy
fixed `"session-salt"` second (SR-04), this single helper covers both new and
pre-migration genesis blocks. `authenticate(passphrase, seed)` ≡
`deriveMasterKey(seed)` in the WASM (`authenticate` ignores the passphrase),
so the recovered seed is fed through `deriveMasterKey`/`authenticate` exactly
as today.

### Legacy migration (one-shot)

If a pre-fix installation still has a raw `phpoc_seed` key, the login path
prefers the genesis `recovery_seed_enc` and **deletes** the legacy raw key on
success. If (theoretically) a genesis lacks `recovery_seed_enc` but a raw key
exists, fall back to the raw key, write the envelope into the genesis block,
and delete the raw key. After the fix, no code path reads or writes `phpoc_seed`.

## Test Groups

### Group A: `seed_vault.js` — envelope + recovery (pure) — ~9 tests
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| A1 | `seedEnvelopeFromGenesis(genesis)` returns `{identityPubKey, recoverySeedEnc}` from the nested `identity` shape | envelope extraction | single place that knows the wire shape |
| A2 | `seedEnvelopeFromGenesis` returns `null` for a genesis with no `identity`/`identity.recovery_seed_enc` | missing-envelope handling | caller gets a clear "no envelope" signal |
| A3 | `recoverSeedFromGenesis` returns the original seed for a per-user-salt envelope (correct passphrase) | happy path | canonical SR-04 path |
| A4 | `recoverSeedFromGenesis` returns the seed for a legacy fixed-salt envelope (no `identity_pub_key`) | backward compat | pre-migration genesis must still unlock |
| A5 | `recoverSeedFromGenesis` throws `Incorrect passphrase` on wrong passphrase | passphrase gating | the passphrase now *matters* (the core of SR-03) |
| A6 | `recoverSeedFromGenesis` throws `No recovery seed envelope` when the genesis has no `recovery_seed_enc` | clear error | distinguishes "corrupt ledger" from "wrong passphrase" |
| A7 | recovered seed passes `deriveMasterKey` (returns 64-hex) — validity gate | seed sanity | guards against accepting garbage plaintext from a coincidental decrypt |
| A8 | round-trip: `encrypt(seed, preferredPdk(...))` → `recoverSeedFromGenesis` returns the same seed | create↔login equivalence | locks envelope encoding to recovery decoding |
| A9 | `recoverSeedFromGenesis` is pure — never touches `phpoc_seed` (no storage reads) | no raw-key reintroduction | enforcement of the new invariant |

### Group B: `DevModeContext.login()` — recover from genesis, no raw key — ~8 tests
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| B1 | `login` reads `ledger:blocks[0]` (genesis), not `phpoc_seed` | source of truth | removes the raw-key read |
| B2 | correct passphrase → MK cached + `bootstrapServices` called | happy path | preserves login UX |
| B3 | wrong passphrase → throws `Incorrect passphrase`, no MK cached | passphrase gating | fail-closed, no accidental unlock |
| B4 | no genesis block → throws "corrupted" error | corrupt-ledger signal | matches current "No recovery seed found" semantics |
| B5 | genesis present but no `recovery_seed_enc` → "corrupted" error | missing envelope | distinguishes from wrong-passphrase |
| B6 | legacy `phpoc_seed` present + genesis envelope present → prefer envelope, delete raw key | one-shot migration | clears the stored MK leak on existing installs |
| B7 | after successful login, `phpoc_seed` key is absent from storage | invariant | the raw seed is gone after unlock |
| B8 | login still refreshes passphrase hash/token (non-critical) but never writes a raw seed | token hygiene | keeps the SR-04 token path without re-introducing raw seed |

### Group C: write paths stop persisting the raw seed — ~6 tests
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| C1 | `createNewLedger` does NOT write `phpoc_seed`; genesis has `recovery_seed_enc`; returns `{seed}` for display | account creation | seed stays encrypted at rest |
| C2 | `confirmImport` does NOT write `phpoc_seed` | file import | same invariant |
| C3 | `connectToWorker` does NOT write `phpoc_seed`; remote genesis `recovery_seed_enc` preserved | restore-from-cloud | Worker chain already carries the envelope |
| C4 | `importFromCloud` (passphrase_only) does NOT write `phpoc_seed` | cloud restore | seed recovered from envelope, not persisted raw |
| C5 | `importFromCloud` (passphrase_seed) does NOT write `phpoc_seed` | cloud restore + seed | user-supplied seed still only in the envelope |
| C6 | `detectExistingData` returns true after create via `ledger:blocks`/`entries` (not `phpoc_seed`) | landing detection | `phpoc_seed` was a proxy; must not break fresh-vs-existing detection |

### Group D: `export_auth.js` + `reauth.js` + `rekey_service.js` — ~9 tests
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| D1 | `exportWithAuth` recovers the seed from genesis `recovery_seed_enc` (no `phpoc_seed` read) | export auth | export must still authenticate without raw key |
| D2 | `exportWithAuth` wrong passphrase → `Incorrect passphrase` | export gating | passphrase now required |
| D3 | `performReauth` recovers the seed from genesis (no `phpoc_seed` read) | re-auth overlay | same invariant in the re-auth path |
| D4 | `performReauth` wrong passphrase → `Incorrect passphrase` | re-auth gating | passphrase now required |
| D5 | `RekeyService.rekey` recovers the old seed from genesis (no `phpoc_seed`) | re-key | re-key needs the old seed only transiently |
| D6 | `RekeyService.rekey` does NOT write raw `phpoc_seed` (writes only `recovery_seed_enc` + tokens) | re-key write | the re-keyed seed stays encrypted |
| D7 | `preflightSnapshotAndWrite` backup is still valid without a `phpoc_seed` read | preflight backup | backup no longer carries a raw seed |
| D8 | re-key round-trip: after rekey, `login` succeeds with the new passphrase (envelope rewritten) | end-to-end | rekey → unlock continuity |
| D9 | export/re-auth/re-key never call `storage.get('phpoc_seed')` (mock storage asserts) | no raw reads anywhere | hard enforcement across all secret paths |

### Group E: debug `console.log` removed — ~3 tests
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| E1 | no `console.log`/`console.info`/`console.warn` call emits the raw seed value during `createNewLedger` | secret never logged | the explicit SR-03 debug-leak |
| E2 | the `INDEXEDDB STORED KEYS` debug block no longer logs `phpoc_seed` | debug hygiene | removes the leaked key line |
| E3 | static scan: source no longer contains `console.log('phpoc_seed'` / a `STORED_SEED_KEY` log | regression guard | prevents reintroduction |

### Group F: cross-client / regression parity — ~5 tests
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| F1 | Web create → login → export round-trips to the same seed via `recovery_seed_enc` | parity | Web must not diverge from CLI/Python seed-vault semantics |
| F2 | restore-from-cloud (`connectToWorker`) then `login` works with no raw seed (remote envelope decrypts) | restore continuity | SR-04 Group D unblocked this path |
| F3 | existing `sr04_pdk_salt_divergence_test.mjs` stays GREEN | SR-04 regression | fixed-salt fallback still intact |
| F4 | existing `rekey_service_web_test.mjs` C-2 invariants stay GREEN after removing raw write | rekey regression | rekey behavior preserved |
| F5 | existing `worker_connect_*` tests updated: no `phpoc_seed` written; envelope is the single source of truth | regression | the affected suites keep passing with the new model |

## Test-harness notes

- **Key-checking mock required.** `test/mock_crypto.mjs` `decrypt()` returns
  plaintext regardless of key, so it cannot exercise A5/B3/D2/D4 (wrong-PDK
  decrypt). A local `KeyedMockCrypto`-style encrypt/decrypt (prefix =
  `sha256(key)`) — or the real WASM `CryptoService` (as `rekey_service_web_test.mjs`
  does) — must be used for the wrong-passphrase assertions. Unit tests of
  `seed_vault.js` use a deterministic key-checking mock; integration tests of
  `login`/`exportWithAuth`/`performReauth`/`rekey` may reuse the real WASM.
- **Run rules.** Node tests individually (`node --test test/<name>.mjs`);
  component tests via `npx vitest run test/<name>.test.mjs`. Do NOT run
  `node --test` over the whole `test/` dir (71-min hang — see SESSION_HANDOFF).
- **Existing tests to update in Phase 2/3** (currently set/assert `phpoc_seed`):
  `reauth_logic_test.mjs`, `reauth_integration_test.mjs`,
  `reauth_genesis_mismatch_test.mjs`, `export_passphrase_validation_test.mjs`,
  `import_orchestration_test.mjs`, `no_fallback_cookie_test.mjs`,
  `worker_connect_onboarding_test.mjs`, `worker_connect_active_rows_test.mjs`,
  `worker_connect_blocks_format_test.mjs`, `worker_connect_fullchain_regression_test.mjs`,
  `rekey_service_web_test.mjs`, `commonplace_settings_rekey_test.mjs`,
  `sr04_pdk_salt_divergence_test.mjs`, `c2_cross_client_verify.mjs`, `c2_live_rekey.mjs`.

## Summary

- **Total assertions:** 40 (Groups A–F)
- **Group counts:** A=9, B=8, C=6, D=9, E=3, F=5
- **New source module:** `phpoc-web/src/crypto/seed_vault.js`
- **Modified source:** `DevModeContext.jsx`, `export_auth.js`, `reauth.js`, `rekey_service.js`
- **Key coverage areas:** envelope extraction/recovery, login passphrase gating,
  all four write-path removals, export/re-auth/re-key recovery, debug-log removal,
  cross-client parity and regression.
- **Key invariant:** after the fix, `phpoc_seed` is never read nor written; the
  genesis `identity.recovery_seed_enc` (PDK-encrypted seed) is the single source
  of truth for the recovery seed.
