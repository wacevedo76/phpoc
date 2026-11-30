# CLI Restore-from-Cloud ↔ Flutter Parity — Test Exploration (Phase 1)

> **Plan:** Bring `ph onboarding http cloudflare` (and `ph onboarding git` /
> `ph onboarding file`) into behavioral parity with `phpoc-flutter`'s
> `restoreFromCloud` flow, treating Flutter as the reference implementation.
> **Status:** 🔜 Phase 1 (test exploration / blueprint)
> **Next Phase:** Phase 2 (RED — test definition) for WI-1 → WI-2 → WI-4,
> after the WI-3 decision is resolved.
> **Purpose:** Blueprint of every assertion required to close each parity gap,
> before writing any test or code.

## Background / Discovery

The CLI and Flutter both restore a personal ledger from a Worker (Cloudflare) via
the same wire format — `ledger/hash_index.json` (plaintext) + `ledger/blocks/NNNNNN.json`
(obfuscated) using the same blob-obfuscation scheme. The storage/wire layer is
already aligned. The divergence is in **orchestration semantics**: Flutter
validates the chain before any write, fails open, preserves the canonical genesis,
mints a device identity, and reports structured results. The CLI currently:

1. Validates only `prev_hash` linkage + hash-key presence in `_verify_chain`, and
   defers full per-entry hash / seal / content-hash validation until *after*
   `ledger.json` is written **and after `_recover_ledger` has re-sealed the chain** —
   so Step 8 (`_verify_ledger`) only ever verifies the CLI's own re-sealed chain,
   never the original remote chain (D4 violation).
2. Hard-aborts the whole onboarding when the Worker is unreachable, a block pull
   fails, or the remote is empty (no fail-open path).
3. Re-seals/re-signs the entire chain and rewrites genesis `recovery_seed_enc` in
   `_recover_ledger` (mutating the canonical chain).
4. Mints device identity only at the end of `run_onboarding` (summary step via
   `RandomUUIDDeviceIdentityProvider.get_device_identity(mk)`) — already persisted
   in the happy path, but not guaranteed in the fail-open path and not surfaced
   in the return value.
5. Reports results as `True/False` only — no structured failure/blocks-pulled data.
6. `_handle_staging_key_mismatch` **auto-deletes** the remote staging blob it cannot
   decrypt — a destructive remote mutation during onboarding that contradicts the
   fail-open principle (flagged, see §Deferred).

Two items from the initial gap scan are **already in line (no change needed)**:

- **Staging dedup** — Flutter seeds staging from pulled blocks to feed its
  Dashboard/History UI, so it must skip the separate staging-blob pull when blocks
  were pulled. The CLI's model is different and correct: `ledger.json` = committed
  entries, `staging.json` = pending entries, and `ph list all` reads both. Pulling
  both is non-duplicative. **N/A.**
- **Credential storage / bounded concurrency** — Flutter uses
  `flutter_secure_storage` (platform keychain) and isolates (mobile-ANR concern).
  The CLI already supports `$PHPOC_CLOUDFLARE_API_KEY`; sequential single-threaded
  pulls are fine for a terminal tool. Structured failure reporting is folded into
  WI-2; bounded concurrency is deferred (optional, see §Deferred).

## Architecture Overview

### Code paths

```
phpoc_cli/onboarding.py
  run_onboarding(config_manager, transport, ...)
    ├─ _pull_ledger_blocks()      → pull_blocks() from domain/ledger/remote_sync.py
    ├─ _pull_staging()            → pulls staging/blob
    ├─ _pull_index()              → pulls ledger/hash_index.json
    └─ _recover_ledger()          → re-encrypt seed, re-seal + re-sign ALL blocks, push

domain/ledger/remote_sync.py
  pull_blocks(...)                → _list_remote_block_indices → deobfuscate each → _verify_chain
  _verify_chain(blocks)           → prev_hash linkage + hash-key presence ONLY
  _obfuscate_block / _deobfuscate_block / _list_remote_block_indices

domain/ledger/helpers.py
  verify_entry_hash_two_way(hash_data, stored_hash)   ← 4-way serialization fallback (EXISTS)

security/device_identity.py
  RandomUUIDDeviceIdentityProvider(MK)                ← device identity (EXISTS, minted at summary step)
```

### Flutter reference behaviors (to match)

| Flutter behavior | CLI target |
|------------------|------------|
| `validatePulledChain` fail-fast before DB write | validate chain before `ledger.json` write |
| `restoreFromCloud` fails open (write valid genesis on pull failure) | fail-open restore |
| `keepExistingGenesis: true` (preserve canonical genesis, no re-seal) | preserve imported genesis |
| `device_uuid` UUIDv4 minted in `_postImportSetup` | identity already minted in happy path; guarantee in fail-open path |
| `PullResult` with `failedBlocks` + timeouts | structured result + partial-failure report |

### Directives implicated

- **D4** Cryptographic Chain of Trust — every entry hash must verify before trust.
- **D5** Append-Only Immutability — restore must never rewrite historical linkage.
- **D8** Recoverability — every final ledger state has a genesis root + seed path.
- **D9** Backward Compatibility — a pulled canonical (R2) genesis is preserved.
- **D10** Testing Integrity — each fix requires regression assertions.
- **D11** Staging/Ledger Separation — pending vs committed stay distinct.

## Work Items

Four work items (WI-1…WI-4) plus one decision-gated item (WI-3). Each maps to one
coherent source change and flows through its own 4-phase TDD pass.

| WI | Gap | Directive | Files (Phase 3) |
|----|-----|-----------|-----------------|
| WI-1 | Fail-fast chain validation before import | D4, D10 | `domain/ledger/remote_sync.py`, `phpoc_cli/onboarding.py` |
| WI-2 | Fail-open restore + structured result | D6, D8, D10 | `phpoc_cli/onboarding.py` |
| WI-3 | Preserve canonical genesis (no full re-seal) | D5, D8, D9 | `phpoc_cli/onboarding.py`, `domain/ledger/engine.py` |
| WI-4 | Device identity on onboarding | D6, D8 | `phpoc_cli/onboarding.py` |

### WI-3 decision (blocking, read `docs/design/TOP_LEVEL_DIRECTIVES.md` D4/D5/D8/D9 first)

The CLI's `_recover_ledger` re-encrypts the seed into genesis `recovery_seed_enc`
and re-seals/re-signs the whole chain (asserted by existing
`test_06_ledger_blocks_are_re_sealed` in `tests/test_onboarding_e2e.py`). Flutter
instead keeps the imported genesis byte-for-byte and stores the new
passphrase-protected seed in a *separate vault*, leaving the chain untouched.

Two options — decide before WI-3 Phase 2:

- **(a) Flutter-style (recommended):** onboarding preserves the imported chain and
  stores the seed in a CLI-side vault (identity/config) encrypted under the new
  passphrase PDK. No re-seal, no push of re-chained blocks. Requires a new
  CLI-side "vault seed" field + a small auth-path change so `ph view` can derive
  the MK from the vault (not from genesis `recovery_seed_enc`). Reuses the
  existing `get_pdk_salt_from_genesis` for the PDK salt (so the same passphrase
  → same PDK path is preserved). Existing `test_06` changes to assert preservation.
- **(b) Keep CLI re-seal model:** retain current behavior but document it as a
  known cross-client divergence (CLI restore mutates the canonical chain).

**Recommendation:** option (a), because option (b) means a CLI restore rewrites
the chain that Web/Flutter then read, breaking cross-client verify (D4/D5) and
D9. This needs an ADR entry under `docs/design/ARCHITECTURAL_DECISIONS.md` when
committed.

## Test Groups

### WI-1 · Group A — chain validation before import (14 tests)

Reuse the canonical `LedgerChain.verify()` (seal + prev_hash + per-entry hash +
content-hash + identity-seal) on the **in-memory pulled blocks** before
`ledger.json` is written and before `_recover_ledger` re-seals. Today
`_verify_chain` (remote_sync.py) checks only prev_hash + hash-key presence, and
the full verifier runs only at Step 8 *after* re-seal — so the original remote
chain is never actually verified. Ordering changes to: pull blocks → extract
identity secret from genesis (in-memory, `_extract_identity_from_genesis`) →
verify → write. Per-entry hash uses the existing
`domain/ledger/helpers.py::verify_entry_hash_two_way` 4-way fallback.

| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| A1 | A chain whose first block is not `type == "genesis"` is rejected | Genesis is the D8 cryptographic root | Trusting a non-genesis root breaks chain-of-trust (D4) |
| A2 | A day-block entry missing `hash` or `data` is rejected | Structural validity | Silent structural gaps corrupt verification |
| A3 | A day-block whose entry hash mismatches **all four** serialization fallbacks is rejected | Per-entry hash integrity (D4) | A single tampered entry must invalidate the pull |
| A4 | A valid entry whose hash matches any of the 4 fallbacks (sorted+indent2, sorted+compact, compact-nospace, nosorted+indent2) is **accepted** | Forward-compat with legacy serialization | False rejections strand users with valid legacy chains (D9) |
| A5 | A `prev_hash` linkage break between consecutive blocks is rejected | Chain linkage (D4/D5) | Skipped/out-of-order blocks must be caught |
| A6 | `month_summary` / `year_summary` blocks are skipped for per-entry hash (not falsely rejected) | Summary blocks use a different hash convention | Avoid false negatives on valid summary blocks |
| A7 | A block whose seal (`day_hash`/`month_hash`/`year_hash`) does not verify against the ADR-029a per-type whitelist is rejected | Block seal integrity (D4) | A tampered/re-signed block must not pass |
| A8 | A block whose `identity_seal` MAC does not verify (when the identity secret is recoverable from genesis) is rejected | Identity seal (D4) | Blocks are signed with the device identity; a bad MAC is tampering |
| A9 | A day entry with a `content_hash` that fails verification at `format_version >= 0.4.0` is rejected | Content-hash integrity (D4) | Guards ciphertext-bound entry integrity |
| A10 | Validation raises a **distinct, actionable** error (with block + entry index), not a bare `Exception` | Diagnosability | Operators need to know *which* block failed |
| B1 | Onboarding verifies the assembled chain **before** writing `ledger.json` | Fail-fast ordering | No write may precede full validation (D4) |
| B2 | On validation failure, onboarding does **not** write `ledger.json` (or `identity.json`) | Atomicity | A failed pull must not corrupt an existing ledger |
| B3 | The validation error message surfaces the failing block index + entry index | Operability | Mirrors Flutter `failedBlocks` granularity |
| B4 | An empty remote (`[]`) returns `None` cleanly without a validation crash | Edge case | Empty remote must fall through to fail-open (WI-2) |

### WI-2 · Group C — fail-open restore + structured result (6 tests)

`run_onboarding` must not hard-abort. Replace `True/False` return with a
`RestoreResult` dataclass (`success`, `blocks_pulled`, `failed_blocks`,
`errors`, `genesis_written`).

| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| C1 | Worker unreachable → onboarding still writes a valid genesis + identity, returns `success=True` with an error recorded | Fail-open (D6/D8) | A user must not be stranded without a ledger because R2 is down |
| C2 | Zero blocks pulled → valid empty ledger root is written (genesis present) | D8 recoverability | Empty remote still yields a usable local ledger |
| C3 | Return value is a `RestoreResult` with `success` + `blocks_pulled` + `failed_blocks` + `errors` | Structured reporting | Matches Flutter `PullResult` |
| C4 | Partial pull (some blocks fail deobfuscation/hash) imports the good **prefix** and records the failed block indices | Partial-failure resilience | Best-effort restore mirrors Flutter `failedBlocks` |
| C5 | A failed/degraded pull never leaves a half-written `ledger.json` (atomic write) | Data integrity | No torn ledger state (D4/D8) |
| C6 | The recovery seed is still validated **fail-fast** before any write, even in fail-open mode | Security gate unchanged | Fail-open must not bypass the seed gate (D2) |

### WI-3 · Group D — preserve canonical genesis (6 tests, decision-gated)

Scoped to option (a). Under option (b), D1–D5 are dropped and D6 documents the
divergence instead.

| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| D1 | After restore, the imported genesis block hash is unchanged (no genesis re-seal) | Preserve canonical genesis (D9) | Genesis is the cryptographic root; mutating it invalidates the chain |
| D2 | Day-block hashes are unchanged after restore (no full-chain re-seal) | D5 append-only | Re-signing the whole chain rewrites history |
| D3 | `prev_hash` linkage is byte-for-byte unchanged | D4/D5 | Historical linkage is immutable |
| D4 | The new passphrase is recoverable via a **separate vault** (config/identity), and the next `ph view` derives the MK from it — without mutating the chain | D8 recoverability | Recoverability without chain mutation |
| D5 | No re-chained blocks are pushed to remote after restore | Cross-client integrity | A CLI restore must not rewrite the canonical remote chain |
| D6 | `ph recover` (the explicit re-seal/recovery command) retains its re-seal behavior, decoupled from onboarding | Scope separation | The intentional re-seal path stays available, only onboarding adopts preservation |

### WI-4 · Group E — device identity in the fail-open path (3 tests)

Mostly already in line: `run_onboarding` already mints and persists the device
identity at the summary step via
`security/device_identity.py::RandomUUIDDeviceIdentityProvider.get_device_identity(mk)`
(prefers I-09 `device_local_secret` derivation, else UUIDv4, and persists
`device_id`/`device_label`/proof to config). The residual gap is **ordering**:
the mint happens only after `_recover_ledger` succeeds, so a fail-open (WI-2)
restore would skip it, and it is not surfaced in the return value.

| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| E1 | (guard) Successful onboarding still mints + persists the device identity — regression guard | Device presence (D6) | Lock in the existing behavior while reordering |
| E2 | (guard) The identity is stable across a re-run (reuses existing, no new UUID) | Idempotency | Re-minting breaks remote-identity checks |
| E3 | Identity is minted even on a fail-open (degraded) restore | D8 completeness | A degraded restore still yields a fully-identified device |

## Coverage Map & Summary

| WI | Group | Assertions | Fix category | Source change (Phase 3) |
|----|-------|-----------|--------------|--------------------------|
| WI-1 | A (validation) | 14 (A1–A10, B1–B4) | code | `onboarding.py` (+ reuse `LedgerChain.verify`) |
| WI-2 | C (fail-open) | 6 (C1–C6) | code | `onboarding.py` |
| WI-3 | D (genesis) | 6 (D1–D6) | code + ADR | `onboarding.py` + `engine.py` |
| WI-4 | E (device id) | 3 (E1–E3) | code + guard | `onboarding.py` |

- **Total assertions:** 29 (A×14, C×6, D×6, E×3)
- **Existing test that must change:** `test_06_ledger_blocks_are_re_sealed`
  (`tests/test_onboarding_e2e.py`) — under WI-3 option (a) it becomes
  `test_ledger_blocks_are_preserved`.
- **Test files (Phase 2/3):**
  - extend `tests/test_onboarding_e2e.py` (reuses `MockOnboardingTransport`,
    `_prepopulate_full`, `_prepopulate_chain_divergent`)
  - new `tests/test_cli_restore_validation.py` (WI-1, reuse `LedgerChain.verify` on in-memory blocks)
  - new `tests/test_cli_restore_fail_open.py` (WI-2)
  - new `tests/test_cli_restore_genesis.py` (WI-3, decision-gated)
  - new `tests/test_cli_restore_device_identity.py` (WI-4)

## 4-Phase TDD Execution Plan

Execute per work item; WI-1 → WI-2 → WI-4 are independent after WI-1 lands
(WI-2's fail-open relies on WI-1's validation). WI-3 is gated on the decision.

### Phase 1 (this doc)
- Deliverable: assertion tables above + decision flag for WI-3. ✅

### Phase 2 (RED)
- WI-1: write `test_cli_restore_validation.py` (A1–A10, B1–B4) → RED.
- WI-2: write `test_cli_restore_fail_open.py` (C1–C6) → RED.
- WI-4: write `test_cli_restore_device_identity.py` (E1–E3) → RED.
- WI-3 (after decision): write `test_cli_restore_genesis.py` (D1–D6) → RED.
- Command: `python3 -m pytest tests/test_cli_restore_*.py -x`.

### Phase 3 (GREEN)
- WI-1: verify the in-memory pulled blocks via `LedgerChain.verify()` (construct a
  chain/domain from the pulled list) in `onboarding.py` before any write; extract
  identity secret first so identity seals are checked.
- WI-2: add `RestoreResult` dataclass; wrap pull/validation in fail-open handling;
  atomic write of `ledger.json`.
- WI-4: move the existing `RandomUUIDDeviceIdentityProvider.get_device_identity(mk)`
  mint earlier so it runs in all paths (including fail-open); surface it in the result.
- WI-3: implement option (a) vault-seed path + auth-path change; drop `_recover_ledger`
  re-seal from onboarding; add ADR.

### Phase 4 (REFACTOR)
- DRY the shared chain-validation call between `pull_blocks` and any future
  `verify` command; extract the 4-way fallback into one helper if duplicated.
- Review the WI-2 fail-open error aggregation for clarity; ensure `RestoreResult`
  is the single return contract.
- DOX pass: update `docs/reference/MAP.md` (new files), `docs/planning/ROADMAP.md`,
  `docs/design/ARCHITECTURAL_DECISIONS.md` (WI-3 ADR), `phpoc_cli/AGENTS.md`
  (onboarding contract), and this doc's status.

## Key Coverage Areas
1. Every pull is fully validated (genesis type + per-entry 4-way hash + prev_hash) **before** any local write (D4).
2. Restore fails open with a valid genesis root and structured `RestoreResult` (D6/D8).
3. The canonical genesis + chain linkage are preserved, not re-sealed (D5/D9) — pending WI-3 decision.
4. Onboarding mints a stable device identity and guarantees it in the fail-open path (D6/D8).
5. A failed pull never corrupts an existing ledger (atomic writes).

## Deferred / Out of Scope
- Bounded concurrency (5) + timeouts (20s/120s/60s) + isolate offload — Flutter
  mobile concerns; revisit only if CLI large-chain pulls show latency.
- Staging dedup — already in line (CLI committed/pending model differs from Flutter).
- Credential storage — CLI `$PHPOC_CLOUDFLARE_API_KEY` is the platform-appropriate
  secure option; no keychain equivalent to port.
- **Staging key-mismatch auto-delete** — `_handle_staging_key_mismatch` deletes the
  remote staging blob it cannot decrypt (quarantine + `transport.delete`). This is a
  destructive remote mutation during onboarding that contradicts the fail-open
  principle. Flagged as a separate product/design decision, not part of restore-parity
  scope.
