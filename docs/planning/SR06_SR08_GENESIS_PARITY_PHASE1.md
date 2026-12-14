# SR-06 + SR-08 — Flutter Genesis Parity (Test Exploration / Phase 1)

> **Flaw docs:** `docs/design/flaws/SR-06_GENESIS_SEAL_MISMATCH.md`, `docs/design/flaws/SR-08_GENESIS_REPLACEMENT_RESEAL.md`
> **Purpose:** Blueprint of all needed test assertions before writing any test code.
> **Status:** ✅ Phase 1 (blueprint) + Phase 2 (RED) + Phase 3 (GREEN) + Phase 4 (REFACTOR) complete — 54 parity tests + 4 refactor tests, +58 green / −0 red
> **Next Phase:** none (TDD cycle complete)
> **Clients:** Flutter (code) + Web/Python (verification-only parity anchors)

---

## Architecture Overview

Three inconsistent genesis representations exist today in `phpoc-flutter`, while
Web and Python already agree on a canonical nested-`identity` shape. This blueprint
converges Flutter's fresh-genesis path onto that canonical shape and removes the
unsafe SR-08 rewrite path, with a backward-compat read path for legacy ledgers (D9).

### Canonical genesis (Web `chain.js buildGenesisBlock` = reference; Python `security/auth.py` reads the same shape)

```jsonc
{
  "type": "genesis",
  "day_index": 0,
  "date": "2026-12-10",              // ISO-8601, SEALED (whitelist includes date)
  "identity": {                      // OUTSIDE the seal — never a seal input
    "username": "…",
    "email": "…",
    "recovery_seed_enc": "…",        // encrypt(seedB64, PDK with per-user salt)
    "identity_pub_key": "…",         // SHA-256(raw 32-byte identity_secret) → 64-hex
    "identity_secret_enc_fallback": "…" // encrypt(identity_secret, MK)
  },
  "prev_hash": "0…0",               // 64 zeros
  "entries": [],
  "block_hash": "…",                 // seal over {type, day_index, date, prev_hash, entries}
  "identity_seal": "…"               // HMAC-SHA256(block_hash, identity_secret)
}
```

- **Seal whitelist** (ADR-029/029a, identical across all three clients):
  `genesis → {type, day_index, date, prev_hash, entries, original_hash}`.
  `date` **is** sealed; `identity`, `format_version`, `key_version`, `username`,
  `email`, `identity_seal`, `block_hash` are **never** seal inputs.
- **`identity_seal`** is an HMAC over `block_hash` keyed by a **separate device
  identity secret** (32 bytes), NOT the Master Key and NOT over `data_enc`.
- **`identity_pub_key = SHA-256(raw identity_secret)`** (raw-bytes convention —
  already correct in Flutter `CryptoService.identityPubKey`).
- **Per-user PDK salt** (SR-04): `recovery_seed_enc` is encrypted with
  `derivePdkWithSalt(passphrase, derivePdkSalt(identity_pub_key), 600000)`.

### Current Flutter divergences (the bug surface)

1. **`onboarding_service.dart::_buildAndPersistGenesis`** (fresh create/seed-import):
   - seals `{type, day_index, date, prev_hash, entries}` (date ✓) but stores
     `data_enc = base64(json({"seed": encryptedSeed}))` — **loses `date`, `identity`,
     `day_index`, `entries`** on round-trip → SR-06 seal mismatch.
   - `identity_seal = crypto.seal(dataEncB64, mk)` — seals **over `data_enc` with MK**,
     not over `block_hash` with an identity secret (divergent).
   - generates **no identity secret**, persists **no `identity_pub_key`** (blocks SR-04).
   - `encryptedSeed = encrypt(seedB64, derivePdk(passphrase, iters))` — **fixed
     `session-salt`** PDK (SR-04 Group D gap).
2. **`chain.dart::buildGenesisBlock`** (second, divergent constructor):
   - **flat** `recovery_seed_enc` / `identity_pub_key` / `identity_secret_enc_fallback`
     (not nested `identity`), **no `date`** (seal omits it), flat `format_version`/`key_version`/`username`/`email`.
3. **`phpsec_format.dart` / `LedgerBackupService._serializeCanonicalMap`**:
   - misleading comment "genesis is sealed without date on the Flutter side" —
     contradicts the canonical whitelist (all three clients seal `date`).

### SR-08 (same `_buildAndPersistGenesis` flow)

`_buildAndPersistGenesis` runs `DELETE FROM blocks WHERE block_type='genesis'` then
`UPDATE blocks SET prev_hash=… WHERE block_type='day' AND block_index=1` **without
re-sealing day block 1**. Latent today (all callers pass `keepExistingGenesis:true`),
but an unsafe path against a non-empty chain.

### Shared seam with SR-04 / SR-03 / CLI WI-3

- Persisting `identity_pub_key` in genesis (Group G) is the seam SR-04 Group D needs
  to wire per-user-salt PDK into `auth_service`/`rekey_service`.
- Building `recovery_seed_enc` with the per-user PDK (Group A9) is part of the
  canonical genesis shape and unavoidably overlaps SR-04's onboarding wiring.
- Canonical genesis preservation is the same decision CLI restore WI-3 is gated on.

### Directives satisfied (read `docs/design/TOP_LEVEL_DIRECTIVES.md`)

D2 (seed PDK-encrypted, per-user salt), D4 (mandatory identity signature over
`block_hash`), D7 (identity secret is a separate sub-key from MK), D8 (identity
secret embedded in genesis via `identity_secret_enc_fallback` — recoverable from
genesis alone), D9 (legacy Flutter genesis still verifies/decrypts).

---

## Open decision (confirm before Phase 3)

SR-06's literal fix is "store the full sealed map **or** stop sealing `date`".
The **recommended direction** (and what this blueprint asserts) is the larger
option (c): introduce the device identity secret and converge on the canonical
nested-`identity` genesis. This matches the Flutter AGENTS invariant ("genesis
wire `identity` is nested") and unblocks SR-04/SR-03/WI-3, but it is a bigger
change than the two options in the flaw doc and may warrant an ADR update to
ADR-001 (sovereign key) / a note in ARCHITECTURAL_DECISIONS.md.

**Decision gates (all confirmed before Phase 2):**
- [x] Confirm option (c) — canonical nested-identity genesis + device identity secret.
- [x] Confirm backward-compat scope: legacy Flutter genesis must still **verify**
      and **unlock** (no forced migration), per D9.
- [x] Confirm `identity_secret` persistence location — **in-ledger fallback
      `identity_secret_enc_fallback` only**, recovered on demand (no new raw-secret store; avoids an SR-03-style anti-pattern).

---

## Test Groups

### Group A: Canonical genesis shape — 14 tests

| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| A1 | Fresh genesis carries a nested `identity` object (not flat `recovery_seed_enc`/`identity_pub_key`/`identity_secret_enc_fallback`) | Shape parity | Flutter AGENTS invariant "genesis wire identity is nested"; Python reads `ledger[0]["identity"]` |
| A2 | `identity` contains all five keys: `username`, `email`, `recovery_seed_enc`, `identity_pub_key`, `identity_secret_enc_fallback` | Completeness (D8) | Recovery from genesis alone requires the full identity |
| A3 | `date` is present and ISO-8601 `YYYY-MM-DD` | Seal input | Canonical whitelist seals `date`; Web emits ISO-8601 |
| A4 | `block_hash` == HMAC over `{type, day_index, date, prev_hash, entries}` only | Seal correctness | `identity`/metadata must never leak into the seal (D4) |
| A5 | Mutating `identity` fields does NOT change `block_hash` | Seal boundary | `identity` is outside the ADR-029a seal set |
| A6 | `identity_seal` == HMAC-SHA256(`block_hash`, identity_secret) | Signature correctness | Canonical signs the block hash with the identity secret, not MK |
| A7 | `identity_seal` is NOT MK-over-`data_enc` (old behavior absent) | Regression | Removes the divergent `crypto.seal(dataEncB64, mk)` identity seal |
| A8 | `identity_pub_key` == SHA-256(raw 32-byte identity_secret) hex, 64 chars | Key convention | Raw-bytes convention (matches Web/Python + `CryptoService.identityPubKey`) |
| A9 | `recovery_seed_enc` decrypts to `seedB64` under `derivePdkWithSalt(passphrase, derivePdkSalt(identity_pub_key), 600000)` | D2 zero-knowledge | Per-user salt is canonical (SR-04); fixed `session-salt` only legacy |
| A10 | `identity_secret_enc_fallback` decrypts to the identity secret under MK | D8 recoverability | Identity must be recoverable from genesis + MK |
| A11 | `day_index == 0`, `prev_hash == 64 zeros`, `entries == []` | Genesis invariants | Chain root linkage (D4) |
| A12 | `format_version` / `key_version` are metadata (present-but-unsealed) | Seal boundary | Only whitelist fields seal; metadata excluded |
| A13 | Genesis is self-contained: identity secret, pub key, and seed all recoverable from the genesis block + MK/PDK | D8 | No external file is irreplaceable |
| A14 | Deterministic: same seed/passphrase/identity_secret/date → identical `block_hash` and `identity_seal` | Determinism | Cross-client byte-identical seals |

### Group B: Constructor unification — 6 tests

| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| B1 | `LedgerChain.buildGenesisBlock` and the onboarding genesis path produce the SAME canonical shape | Single source of truth | Removes the two divergent constructors (SR-06) |
| B2 | Exactly one genesis constructor remains (the divergent onboarding manual payload is gone) | De-dup | Two constructors already drifted on `date`/identity |
| B3 | Onboarding `_buildAndPersistGenesis` delegates to the canonical constructor | Wiring | Fresh create + seed-import share the shape |
| B4 | `PhpSpecFormat.blockToMap` emits the same map the genesis was sealed over (round-trip symmetric) | Serialization | `data_enc` must carry the full sealed map losslessly |
| B5 | `LedgerBackupService._serializeCanonicalMap` treats genesis as sealing `date` (fixes "genesis has no sealed date" comment/logic) | Canonical alignment | All three clients seal `date` for genesis |
| B6 | Misleading comment in `phpsec_format.dart` ("genesis is sealed without date") removed/corrected | Clarity | Contradicts the onboarding code that seals `date` |

### Group C: Export → import → verify round-trip — 8 tests

| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| C1 | Fresh Flutter genesis → `blockToMap` → re-import → `verify()` GREEN | Losslessness | SR-06's core failure: export→import→verify must hold |
| C2 | Exported genesis retains `date` | Seal round-trip | `date` is sealed; dropping it breaks re-verify |
| C3 | Exported genesis retains nested `identity` (all five keys) | Identity round-trip | Identity is unrecoverable if `data_enc` omits it |
| C4 | Re-imported `identity_pub_key` byte-identical to original | Key stability | Per-user salt depends on the persisted pub key |
| C5 | Re-imported `recovery_seed_enc` decrypts to the same `seedB64` | Seed round-trip | Unlock must still work after export/import |
| C6 | Re-imported `identity_secret_enc_fallback` decrypts to the same identity secret | Identity round-trip | Re-signing future blocks must reuse the secret |
| C7 | Full chain (genesis + ≥1 day block) round-trips with `verify()` GREEN | Chain integrity | Genesis change must not break day-block linkage |
| C8 | `data_enc` stores the full sealed map (not just `{"seed"}`) | Storage format | Lossless round-trip requires the whole map in `data_enc` |

### Group D: Cross-client genesis parity — 8 tests

| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| D1 | Flutter-built genesis verifies on Web (`computeSeal`/whitelist) | Web parity | Flutter genesis must import into Web |
| D2 | Flutter-built genesis reads correctly in Python (nested `identity.identity_pub_key` found) | Python parity | Python `derive_pdk_salt` reads `ledger[0]["identity"]["identity_pub_key"]` |
| D3 | Web-built genesis imports into Flutter and `verify()` GREEN | Web→Flutter | Cross-client import direction |
| D4 | Python-built genesis imports into Flutter and `verify()` GREEN | Python→Flutter | Cross-client import direction |
| D5 | `identity_pub_key` byte-identical across all three clients (raw-bytes SHA-256) | Key convention | C-2 follow-up already converged raw-bytes |
| D6 | `block_hash` byte-identical across clients for the same genesis inputs | Seal parity | Same whitelist + same serialization (jsonSort) |
| D7 | `recovery_seed_enc` byte-identical across clients (same seed/passphrase/pub-key) | PDK parity | SR-04 per-user salt convergence |
| D8 | `identity_secret_enc_fallback` byte-identical across clients (same identity_secret/MK) | Enc parity | Same AES-CTR + MK |

### Group E: Backward compatibility (D9) — 7 tests

| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| E1 | Legacy Flutter genesis (`data_enc={"seed"}`, MK-identity-seal) still verifies | D9 | Existing on-device ledgers must keep working |
| E2 | Legacy genesis still unlocks: seed decrypts under the fixed `session-salt` PDK | D9 | No forced migration / re-encrypt |
| E3 | Legacy flat-identity genesis (old `chain.dart buildGenesisBlock`) still verifies | D9 | Pre-convergence ledgers |
| E4 | Mixed ledger (legacy genesis + newly-built day blocks) still verifies | D9 | Genesis shape change must not break day blocks |
| E5 | Legacy universal-`block_hash`/`day_hash` ledgers still verify | D9 | Pre-I-17 hash-key convention |
| E6 | Existing `_phpoc_meta` seed vault still unlocks (no re-encrypt) | D9 | Seed vault is separate from genesis |
| E7 | Identity verification falls back to MK when no `identity_secret_enc_fallback` is present | D9 | Legacy ledgers have no identity secret |

### Group F: SR-08 — genesis-replacement safety — 6 tests

| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| F1 | `_buildAndPersistGenesis` does NOT rewrite day-block-1 `prev_hash` (UPDATE removed) | SR-08 fix | Rewriting a sealed field without re-sealing corrupts the chain |
| F2 | Genesis replacement against a non-empty chain throws / is refused | SR-08 guard | Fresh genesis only on an empty chain |
| F3 | Genesis creation on an empty chain still succeeds | Guard correctness | No false-positive from the empty-chain guard |
| F4 | `keepExistingGenesis:true` never deletes or rewrites an existing genesis | Preservation | Cloud-restore / import must keep the canonical genesis (D9) |
| F5 | After cloud restore, day block 1 `prev_hash` still links to the preserved genesis | Chain integrity | No corruption after restore |
| F6 | Stale comment ("Update block 1's prev_hash…") removed | Clarity | Documents the unsafe path |

### Group G: `identity_pub_key` seam (feeds SR-04) — 5 tests

| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| G1 | Fresh Flutter genesis persists `identity_pub_key` (readable post-onboarding) | Seam | SR-04 Group D needs it to derive the per-user salt |
| G2 | `derivePdkSalt(identity_pub_key)` returns the canonical 32-char salt | Seam | Matches Python `derive_pdk_salt` + Web `derivePdkSalt` |
| G3 | Onboarding genesis builds `recovery_seed_enc` with the per-user PDK (not fixed salt) | Seam overlap | Canonical genesis shape requires per-user salt (shared with SR-04) |
| G4 | Legacy fallback: when no `identity_pub_key` is present, unlock falls back to fixed `session-salt` | D9 + SR-04 | Pre-migration ledgers keep the legacy salt |
| G5 | `identity_pub_key` is preserved (unchanged) across re-key | Key stability | Re-key re-encrypts `_enc`, never re-mints the pub key |

---

## Coverage Summary

| Group | Name | Tests |
|-------|------|-------|
| A | Canonical genesis shape | 14 |
| B | Constructor unification | 6 |
| C | Export/import/verify round-trip | 8 |
| D | Cross-client genesis parity | 8 |
| E | Backward compatibility (D9) | 7 |
| F | SR-08 genesis-replacement safety | 6 |
| G | `identity_pub_key` seam (feeds SR-04) | 5 |
| **Total** | | **54** |

**Key coverage areas:** canonical nested-identity shape + seal boundary (A),
single-constructor convergence (B), lossless round-trip (C), three-client parity
(D), no-forced-migration backward compat (E), SR-08 rewrite removal + guard (F),
and the `identity_pub_key` persistence seam that unblocks SR-04 Group D (G).

**Target files (Phase 3):** `lib/services/onboarding_service.dart`,
`lib/data/ledger/chain.dart`, `lib/core/utils/phpsec_format.dart`,
`lib/services/ledger_backup_service.dart` (comment/logic), and the
`CryptoService` seam already present from SR-04 (`derivePdkSalt`/`derivePdkWithSalt`).

**Test files (Phase 2):** `test/services/sr06_sr08_genesis_parity_test.dart`
(Flutter) + verification-only parity anchors referencing the existing
`testdata/c2_*.json` / `canonical_seal_vectors.json` fixtures.

---

## Phase 2 (RED) — completed

`test/services/sr06_sr08_genesis_parity_test.dart` defines all 54 assertions and is
`dart analyze`-clean. Full-suite run: **`+18 -36` (54 tests)** — RED by design.

### RED distribution (36 failing, all divergence/safety asserts)

| Group | Failing | Assertion IDs |
|-------|---------|---------------|
| A — canonical shape | 13 | A1–A4, A6–A14 (A5 green: identity already outside seal) |
| B — constructor unification | 5 | B1–B5 (B6 is a refactor note, not runtime) |
| C — round-trip | 8 | C1–C8 |
| D — cross-client parity | 2 | D1–D2 (Flutter→Web/Python build parity) |
| E — backward compat (D9) | 4 | E1, E4, E5, E7 (guard-green, will flip after Phase 3) |
| F — SR-08 safety | 1 | F5 (orphan day-block-1 linkage) |
| G — identity_pub_key seam | 3 | G1–G3 (SR-04 wiring) |

### GREEN-by-design (18, read-parity + already-correct anchors)

D3–D8 (Web/Python-built genesis already imports + verifies against the committed
`c2_cross_client_fixture.json`), E2/E3/E6 (legacy read paths unaffected), F1–F4/F6
(guards already hold because `keepExistingGenesis:true` is the only live path), G4/G5
(existing fallback + key-stability), A5, B6.

### Phase-2 notes locked into the tests

- **D7 is read-parity, not byte-parity**: the committed Web fixture predates SR-04
  per-user salt, so its `recovery_seed_enc` decrypts under the fixed session-salt PDK.
  D7 asserts Flutter decrypts with the key the Web used; per-user-salt **generation**
  parity is covered by A9/G3.
- **Identity-secret convention**: the ledger stores the identity secret as a 64-char
  hex string (fallback decrypts to hex). `LedgerChain.identitySecret` currently
  hex-encodes its constructor arg (`secretToHex`), so the test helper `_makeChain`
  bridges canonical hex → raw bytes via `_hexToRaw`. Phase 3 should converge this
  (either accept hex directly or document the raw-bytes convention) — flagged for the
  GREEN implementation, not hidden in the RED tests.
- **Legacy genesis date recovery** (Group E): `blockToMap` falls back to
  `FormatUtils.epochToIsoDate(block.createdAt)` when `data_enc` is legacy `{"seed"}`;
  E1 asserts this fallback rather than injecting a date.

---

## Phase 3 (GREEN) — completed

Canonical genesis convergence implemented. Full-suite run: **`+54` (54 tests)** — GREEN.

### Implementation (target files)

- `lib/data/ledger/chain.dart` — `buildGenesisBlock` is now the single canonical
  genesis constructor: seals `{type, day_index, date, prev_hash, entries}` (plus
  `original_hash` per config), emits the nested `identity` map (outside the seal),
  and no longer emits `format_version` / `key_version` / flat username/email fields.
  Dropped the `formatVersion` parameter.
- `lib/services/onboarding_service.dart` — `_buildAndPersistGenesis` now generates a
  32-byte device identity secret, derives `identity_pub_key` (raw-bytes SHA-256),
  encrypts the recovery seed under the **per-user PDK salt** (SR-04 seam), encrypts
  the identity secret under MK (fallback), builds the canonical genesis via
  `LedgerChain`, and persists the **full sealed map** as `data_enc` (not `{"seed"}`).
  Added `_hexToRaw` (hex → raw bytes for the constructor).
- `lib/core/utils/phpsec_format.dart` — canonical genesis is sealed WITH `date`;
  `blockToMap` falls back to `createdAt` only for legacy entries-only `data_enc`.
- `lib/services/ledger_backup_service.dart` — comment updated (genesis seals WITH
  date); legacy fallback preserved.

### Legacy test-suite convergence

Existing tests that asserted the old flat genesis shape were updated to the canonical
nested-`identity` + `date`-sealed behavior: `chain_test.dart`,
`ledger_verify_fix_test.dart`, `ledger_backup_service_fidelity_test.dart`,
`ledger_backup_service_test.dart` (A2/A7/F2), `ledger_push_service_test.dart` (L2),
`wipe_cloud_onboard_test.dart` (D9), and `smart_sync_test.dart` (A10 searches all
pushed blocks for the committed entry — summary blocks may shift the day-block index).

### Verification

- `flutter test test/services/sr06_sr08_genesis_parity_test.dart` → **+54** (all GREEN).
- `flutter test test/services/` → **+579 ~4** (4 skipped, no failures).
- Full `flutter test` → **+2248 ~4** (no failures).
- `flutter analyze` → **0 `error •`** (311 pre-existing warnings/info only).

---

## Phase 4 (REFACTOR) — completed

Code review + cleanup of the Phase 3 implementation. No behavior change; the
convergence contract and all 54 parity assertions remain GREEN.

### Refactors applied

- **`CryptoService.generateIdentitySecret()`** (pure-Dart `crypto_service.dart` +
  `crypto_service_native.dart` mirror) — extracts the semantically roundabout
  `deriveMasterKey(generateSeed())` idiom into an explicit, documented 32-byte →
  64-char-hex identity-secret generator (PHPSPEC §2.7.1). The native mirror
  implements it in pure Dart (secure random), keeping `frb_generated.dart` at its
  exact 23-function Rust FFI surface. `_buildAndPersistGenesis` now calls
  `crypto.generateIdentitySecret()`.
- **`helpers.dart hexToSecret()`** — the inverse of `secretToHex`, added beside its
  partner so the raw-bytes ↔ hex convention is self-documenting. Replaces the local
  `_hexToRaw` static in `onboarding_service.dart` (imported via
  `show hexToSecret`).
- **Group S regression tests** (`test/data/ledger/helpers_test.dart`, +4) — lock the
  `secretToHex` ↔ `hexToSecret` round-trip and its error handling (odd-length /
  non-hex input).

### Verification (final)

- `flutter test test/data/ledger/helpers_test.dart` → **+26** (Group S +4).
- `flutter test test/services/sr06_sr08_genesis_parity_test.dart` → **+54**.
- Full `flutter test` → **+2284 ~4** (no failures).
- `flutter analyze` → **0 `error •`**.

### Deferred (out of scope — noted, not fixed)

- Unify the identity-secret convention (raw-bytes `LedgerChain` vs hex `rekey_service`)
  across `engine.dart` / `merge.dart` / `summary_policy.dart` / `commonplace_chain.dart`.
  Both paths already converge on the same 32 bytes, but the dual representation is a
  latent foot-gun; flagged for a dedicated future change.
