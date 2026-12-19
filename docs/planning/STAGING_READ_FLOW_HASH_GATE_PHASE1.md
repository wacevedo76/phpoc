# Staging Read-Flow Hash Gate (ADR-034 P3) — Test Exploration (Phase 1)

> **Plan:** `STAGING_CHANGE_DETECTION_PLAN.md` §10 step 4 (P3) + `../design/STAGING_CHANGE_DETECTION_DESIGN.md` §5/§7
> **Purpose:** Blueprint of every test assertion needed for the P3 go/no-go gate — the read-flow
> hash gate (group G) that lets the fast-path phase short-circuit the blob pull when the remote
> cookie's `staging_hash` already matches the local `last_seen_hash`, across CLI / Web / Flutter.
> **Status:** ✅ Phases 1–4 COMPLETE (2026-12-18)
> **Next Phase:** None — P3 complete

---

## Architecture Overview

P0 landed `compute_staging_hash` (byte-identical canonical-row digest). P1 migrated the cookie
schema (`staging_hash`/`seq` remote, `last_seen_hash`/`last_seen_seq` local). P2 made **mutations
write** those fields (every mutation push recomputes the hash and writes both cookies). P3 makes
the **read flow actually consume them** — when the fast-path phase finds a matching specifier, it
compares the remote cookie's `staging_hash` against the local `last_seen_hash` and skips the
expensive blob pull+merge+push when they are equal.

```
Read flow (ADR-034 §7, the P3 target):
1. LOCAL TTL gate: local cookie missing OR TTL > 30 min → REAUTH_NEEDED   (already implemented)
2. NETWORK: pull remote cookie (~200 B / ETag 304; yields staging_hash)    (already implemented)
3. HASH: remote.staging_hash vs local.last_seen_hash
     EQUAL     → skip blob pull+merge+push → READY                         ← P3 (the new gate)
     DIFFERENT → pull blob → merge → push reconciled → set last_seen_hash
     MISSING   → old client / first run → treat as "changed" (full pull+merge)
4. SPECIFIER: remote.device_specifier vs local.device_specifier
     MATCH    → (hash gate above applies)
     MISMATCH → REAUTH_NEEDED (ownership moved — never skipped by a hash match)
```

### Where the gate inserts, per client

- **Python** — `domain/staging/service.py` `check_and_sync()` → `_push_on_fast_path(local_cookie)`.
  Today `_push_on_fast_path` **always** pulls the remote blob + merges + conditionally pushes
  (gated by the legacy `.last_push_hash` / F3 mechanism). P3 inserts the hash gate **before** that
  work: compare the just-pulled remote cookie's `staging_hash` against the local `last_seen_hash`
  (read via `_read_last_seen_hash()`); when both are present and equal, return READY without any
  blob I/O. The `_push_on_fast_path` docstring's "always pull + merge" becomes "pull + merge only
  when the hash differs (or is missing)". (The legacy `.last_push_hash` retire is P4, not P3.)
- **Web** — `phpoc-web/src/sync/sync.js` `_fastPathPhase()`. Today the specifier-match branch pulls
  the **encrypted** staging hash-index SHA-256 (Tier 1) to decide `skipPush`, then `pushBlobOnly()`.
  P3 replaces that with the cookie `staging_hash` gate: `remoteCookie.stagingHash ===
  localCookie.last_seen_hash` → skip blob I/O → READY; else proceed to `_reconcileAndClaim()` /
  `_authGatePhase()` (pull+merge+push). The encrypted hash-index SHA is P4 (hash unification).
- **Flutter** — `phpoc-flutter/lib/data/sync/sync_service.dart` `checkAndSync()` →
  `_fastPathRowLevel()`. Today `_fastPathRowLevel()` pulls the row-level **hash index** and compares
  it (`StagingHashIndex.compare`), pushing when identical or reconciling when different. P3 replaces
  that with the cookie `staging_hash` gate (remote `stagingHash` vs local `last_seen_hash`):
  equal → skip blob I/O; different/missing → `_reconcileAndClaimRowLevel()`.

### Relationship to C3 (read-only observe)

The C3 `observe()` path (opt-in `--observe`) already does a hash gate, but it is a **separate,
read-only observer** (never pushes, never claims, never refreshes TTL). P3 is the gate in the
**default** `check_and_sync` / `checkAndSync` flow. They share the same comparison primitive
(`remote.staging_hash == local.last_seen_hash`) but are wired into different entry points; P3 does
not change `observe()`.

### Phase 4 note — per-client "equal → skip" asymmetry

All three clients share the same predicate (both hashes present AND equal → "remote unchanged"),
but what is skipped differs by architecture:

- **Python** skips the blob **pull** but still pushes pending local writes (the `_push_on_fast_path`
  `remote_unchanged AND local_changed` gate). The CLI has no mutation auto-sync, so the fast path
  is the only push trigger for pending writes.
- **Web + Flutter** skip the whole blob I/O on "equal" (return READY after a cookie touch) because
  their mutation auto-sync (`useAutoSync` / `_afterMutation` debounce) already owns the
  "push pending writes" responsibility.

This asymmetry is intentional, not a bug.

---

## Key decisions (locked in Phase 1, confirmable in Phase 3)

1. **The gate compares exactly two fields:** the parsed remote cookie's `staging_hash` and the local
   cookie's `last_seen_hash`. Both must be present (non-empty 64-hex) for the "equal" short-circuit.
2. **"Equal" requires both present AND equal.** Any absence (remote `staging_hash` missing = legacy
   client; local `last_seen_hash` missing = first run after the P1/P2 migration) is treated as
   **"changed"** and falls through to full pull+merge — never "unchanged" (D9 / §7 step 3).
3. **The gate never bypasses the ownership gate.** It applies only inside the specifier-**match**
   branch; a specifier mismatch still returns `REAUTH_NEEDED` (I1). A hash match on a mismatched
   specifier must not short-circuit to READY.
4. **The gate skips the blob I/O, not the cookie touch.** On a hash match the client still
   `_touchLocalCookie()` (Web/Python) / bumps the local baseline (Flutter) to keep the session TTL
   alive (I4 — reads may touch TTL, but must **not** write `last_seen_hash`/`last_seen_seq`).
5. **After a reconcile (different/missing hash), the local `last_seen_hash` is refreshed** to the
   remote `staging_hash` (the just-reconciled baseline), so the next read hits the equal branch.
6. **Fail-open offline is preserved.** A cookie-pull failure still yields `OFFLINE`/`READY` (Python
   `OFFLINE`; Web `OFFLINE`; Flutter `offline`) — the hash gate must not turn a network failure into
   a throw or a forced reconcile.

---

## Test Groups

### Group G — read-flow hash gate — 18 assertions (6 per client)

#### G-Python (G1–G6) — `domain/staging/service.py`
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| G1 | `check_and_sync()` with a matching specifier and `remote.staging_hash == local.last_seen_hash` returns `READY` **without** calling `_remote.pull(...)` (no blob pull) and without pushing the blob | equal → skip blob | The whole point of P3: the common read stops at the ~200 B cookie pull |
| G2 | `check_and_sync()` with a matching specifier and differing hashes pulls the remote blob + merges (`_push_on_fast_path` → `_remote.pull`) | different → pull+merge | A changed remote must be reconciled, not skipped |
| G3 | remote cookie **lacks** `staging_hash` (legacy client) → full pull+merge (no skip) | missing remote → changed | D9/§7 step 3 — absent hash must never read as "unchanged" |
| G4 | local cookie **lacks** `last_seen_hash` (first run) → full pull+merge (no skip) | missing local → changed | First run has no baseline to compare against |
| G5 | specifier **mismatch** still returns `REAUTH_NEEDED` even when the hashes happen to match | hash gate never bypasses auth | I1 — the cookie (specifier) is the sole auth decision, not the hash |
| G6 | after a differing-hash reconcile, the local cookie's `last_seen_hash` is updated to the remote `staging_hash` | baseline refresh | Makes the next read hit the equal branch |

#### G-Web (G7–G12) — `phpoc-web/src/sync/sync.js`
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| G7 | `_fastPathPhase()` with matching specifier and `remote.stagingHash === local.last_seen_hash` returns `READY` without `pushBlobOnly()` / any blob pull | equal → skip blob | Mirrors G1 |
| G8 | `_fastPathPhase()` with matching specifier and differing hashes proceeds to `_reconcileAndClaim()` (pull+merge+push) | different → pull+merge | Mirrors G2 |
| G9 | remote cookie lacks `stagingHash` → full reconcile (no skip) | missing remote → changed | Mirrors G3 |
| G10 | local cookie lacks `last_seen_hash` → full reconcile (no skip) | missing local → changed | Mirrors G4 |
| G11 | specifier mismatch → `REAUTH_NEEDED` even when hashes match | hash gate never bypasses auth | Mirrors G5 |
| G12 | after a differing-hash reconcile, the local cookie's `last_seen_hash` is refreshed to the remote `stagingHash` | baseline refresh | Mirrors G6 |

#### G-Flutter (G13–G18) — `phpoc-flutter/lib/data/sync/sync_service.dart`
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| G13 | `checkAndSync()` with matching specifier and `remote.stagingHash == local.last_seen_hash` returns `ready` without `_pushStagingRowsToRemote()` / any blob pull | equal → skip blob | Mirrors G1/G7 |
| G14 | `checkAndSync()` with matching specifier and differing hashes calls `_reconcileAndClaimRowLevel()` (pull+merge+push) | different → pull+merge | Mirrors G2/G8 |
| G15 | remote cookie lacks `stagingHash` → full reconcile (no skip) | missing remote → changed | Mirrors G3/G9 |
| G16 | local cookie lacks `last_seen_hash` → full reconcile (no skip) | missing local → changed | Mirrors G4/G10 |
| G17 | specifier mismatch → `reauthNeeded` even when hashes match | hash gate never bypasses auth | Mirrors G5/G11 |
| G18 | after a differing-hash reconcile, the local cookie's `last_seen_hash` is refreshed to the remote `stagingHash` | baseline refresh | Mirrors G6/G12 |

---

## Implementation map (Phase 3 preview)

| Client | File | Change |
|--------|------|--------|
| Python | `domain/staging/service.py` | `check_and_sync()`: after parsing the remote cookie and confirming `matches()`, compare `remote_cookie.staging_hash` vs `self._read_last_seen_hash()`; if both present and equal → `_touch_local_cookie()` + return `READY` (skip `_push_on_fast_path`). Else call `_push_on_fast_path(local_cookie)` and, on its reconcile path, refresh `last_seen_hash` to the pushed/remote hash. |
| Web | `phpoc-web/src/sync/sync.js` | `_fastPathPhase()`: in the `matches()` branch, compare `remoteCookie.stagingHash` vs `localCookie.last_seen_hash`; equal → `_touchLocalCookie()` + `READY`; else route to `_reconcileAndClaim(mk)` (or `pushBlobOnly` + baseline refresh per the reconcile contract). |
| Flutter | `phpoc-flutter/lib/data/sync/sync_service.dart` | `checkAndSync()` / `_fastPathRowLevel()`: in the `matches()` branch, compare `remoteCookie.stagingHash` vs the local cookie's `last_seen_hash`; equal → touch local cookie + `ready`; else `_reconcileAndClaimRowLevel()`. |

## Test file map (Phase 2 preview)

- Python: `tests/test_staging_read_flow_hash_gate.py` (G1–G6) — hermetic, fake transport + fixture cookie.
- Web: `phpoc-web/test/staging_read_flow_hash_gate.mjs` (G7–G12) — hermetic, fake transport/storage.
- Flutter: `phpoc-flutter/test/data/sync/staging_read_flow_hash_gate_test.dart` (G13–G18) — hermetic, fake transport/storage.

## Verification

- `PYTHONPATH=. .venv/bin/python -m pytest tests/test_staging_read_flow_hash_gate.py -v`
- `node --test phpoc-web/test/staging_read_flow_hash_gate.mjs`
- `cd phpoc-flutter && flutter test test/data/sync/staging_read_flow_hash_gate_test.dart`
