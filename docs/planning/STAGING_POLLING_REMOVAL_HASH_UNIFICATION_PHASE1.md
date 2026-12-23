# Staging Polling Removal + Hash Unification (ADR-034 P4) — Test Exploration (Phase 1)

> **Plan:** `STAGING_CHANGE_DETECTION_PLAN.md` §10 step 5 (P4) + `../design/STAGING_CHANGE_DETECTION_DESIGN.md` §8
> **Purpose:** Blueprint of every test assertion needed for the P4 go/no-go gate — retire the
> legacy F3 `.last_push_hash` (Python) and the Web encrypted-index SHA (group I, hash unification),
> and remove the periodic polling timers (DS4) in Flutter + the CLI daemon — now that P3's cookie
> `staging_hash` is the single change-detection authority.
> **Status:** ✅ COMPLETE (all 4 phases, 2026-12-22)
> **Result:** P4 landed — Python F3 `.last_push_hash` helpers deleted + `local_changed` switched to
> canonical `staging_hash` vs `last_seen_hash`; Web `computeHashForIndex` + encrypted-index SHA push
> retired (`clearRemote` still deletes legacy SHA); Flutter periodic timer + coordinator/orchestrator
> deleted; CLI 60s `pull_check` removed. Suites green (Python 2775/2sk, Web sync 311 + ccs2 41 + alignment 23, Flutter 2359/~4).

---

## Architecture Overview

P3 made the read-flow consume the cookie `staging_hash` to short-circuit the blob pull. P4
completes the transition by **removing the now-redundant change-detection machinery**:

1. **Hash unification (group I):** the F3 `.last_push_hash` file (Python — raw SHA-256 of local
   entries, MK-dependent) and the Web Tier-1 encrypted-index SHA (`computeHashForIndex` +
   `REMOTE_STAGING_HASH_INDEX_SHA256`) were the pre-P3 "did staging change?" heuristics. They are
   superseded by the canonical, key-independent `staging_hash` in the device cookie. P4 deletes
   them and switches the remaining decision (`local_changed` in `_push_on_fast_path`) to the
   canonical hash vs the cookie's `last_seen_hash`.

2. **Polling removal (DS4):** ADR-034 decision 4 removes continuous polling in favor of
   event-driven reconciliation (login/reauth/reads/mutations). Flutter's 5-second
   `startPeriodicSync` timer and the CLI daemon's 60-second `pull_check` are retired. The
   `staging/hash_index.json` **stays** (O(1) activity add/remove signal — not change detection).

### What changes, per client

- **Python** (`domain/staging/service.py`): delete `_push_hash_path` / `_compute_staging_hash` (raw)
  / `_get_last_push_hash` / `_save_last_push_hash` / `_update_push_hash`. In `_push_on_fast_path`,
  replace `local_changed = raw_hash != .last_push_hash` with
  `local_changed = compute_staging_hash(canonical_rows) != last_seen_hash`. Drop the
  `_update_push_hash()` calls in `push_to_remote` / `push_blob_only`.
- **Web** (`phpoc-web/src/sync/sync.js` + `staging_hash_index.js`): delete `computeHashForIndex`
  and stop pushing `REMOTE_STAGING_HASH_INDEX_SHA256` (the encrypted-index SHA) from
  `pushBlobOnly`. Keep `buildStagingHashIndex` / `compareStagingHashIndexes` + the
  `REMOTE_STAGING_HASH_INDEX` push (the O(1) index itself).
- **Flutter** (`sync_service.dart` + `features/sync/*`): delete `startPeriodicSync` /
  `stopPeriodicSync` / `_onPeriodicTick` / `defaultPeriodicSyncInterval` + the
  `PeriodicSyncCoordinator` / `PeriodicSyncOrchestrator` + the `periodicSyncCoordinatorProvider`
  wiring (the 5 s timer). Event-driven triggers (mutation auto-sync) remain.
- **CLI** (`phpoc_cli/daemon.py`): remove the 60-second `pull_check` block from `_run_event_loop`;
  keep the file-watcher → debounced `sync()` event-triggered push.

---

## Key decisions (locked in Phase 1, confirmable in Phase 3)

1. **`staging/hash_index.json` stays.** Only the *encrypted-index SHA* (Tier-1 change-detection)
   is removed; the index + `compareStagingHashIndexes` diff remain as the O(1) add/remove signal.
2. **`local_changed` is now key-independent.** P4 replaces the MK-dependent raw hash (F3) with the
   canonical `compute_staging_hash` over non-committed rows, compared to the cookie's
   `last_seen_hash`. The canonical hash is computed via the existing `_compute_canonical_staging_hash`.
3. **Fail-open preserved.** A missing `last_seen_hash` (first run) → `local_changed = True`
   (push). A hash-computation failure → `True` (push). Mirrors the F3 "None → push" contract.
4. **Timer/poll removal is a deletion, not a behavior swap.** No new timer/poll replaces them —
   event-driven triggers (mutation auto-sync, screen build, read gate) are already wired.
5. **Web `compareStagingHashIndexes` survives** (it backs the O(1) add/remove signal), so its tests
   (`ccs2`, `sync_service_test`) stay green; only `computeHashForIndex` (the SHA) is deleted.

---

## Test Groups

### Group I — hash unification — 6 assertions

#### I-Python (I1–I4) — `domain/staging/service.py`
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| I1 | `push_to_remote(mk)` no longer writes `.last_push_hash` (file absent after push) | F3 file retired | The raw-hash side channel is gone; the cookie `staging_hash` is the only baseline |
| I2 | `_push_on_fast_path` with a stale `.last_push_hash` file still decides `local_changed` from the canonical hash vs `last_seen_hash` (the stale file is ignored) | F3 no longer the authority | Proves the decision switched to the key-independent hash |
| I3 | `push_blob_only(mk)` no longer writes `.last_push_hash` | F3 file retired (blob-only path) | Mirrors I1 |
| I4 | the F3 helpers (`_update_push_hash` / `_get_last_push_hash` / `_save_last_push_hash`) are gone (`not hasattr`) | dead code removed | No lingering MK-dependent hash path |

#### I-Web (I5–I6) — `phpoc-web/src/sync/sync.js` + `staging_hash_index.js`
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| I5 | `pushBlobOnly(mk)` no longer pushes `REMOTE_STAGING_HASH_INDEX_SHA256` (only the index) | encrypted-index SHA retired | The SHA was the Tier-1 change-detection authority, now superseded |
| I6 | `computeHashForIndex` is no longer exported from `staging_hash_index.js` | SHA helper removed | `compareStagingHashIndexes`/`buildStagingHashIndex` remain for the O(1) index |

### Group D — polling removal (DS4) — 4 assertions

#### D-Flutter (D1–D3) — `sync_service.dart` + `features/sync/*`
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| D1 | `SyncService` no longer exposes `startPeriodicSync` / `stopPeriodicSync` / `_onPeriodicTick` | timer API removed | DS4 — no continuous polling; event-driven only |
| D2 | `PeriodicSyncCoordinator` + `PeriodicSyncOrchestrator` + `periodicSyncCoordinatorProvider` are removed | coordinator wiring gone | The 5 s timer had no replacement trigger |
| D3 | `defaultPeriodicSyncInterval` constant is gone | interval knob removed | Mirrors D1 |

#### D-CLI (D4) — `phpoc_cli/daemon.py`
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| D4 | `_run_event_loop` never calls `pull_check()` on a time interval (the 60 s remote-drift probe is gone; the file-watcher → `sync()` push remains) | daemon poll retired | DS4 — background push stays event-driven via the file watcher |

---

## Implementation map (Phase 3 preview)

| Client | File | Change |
|--------|------|--------|
| Python | `domain/staging/service.py` | Delete F3 helpers; `_push_on_fast_path` `local_changed` = `_compute_canonical_staging_hash(device_id) != last_seen_hash`; drop `_update_push_hash()` in `push_to_remote`/`push_blob_only` |
| Web | `phpoc-web/src/sync/staging_hash_index.js` | Delete `computeHashForIndex` |
| Web | `phpoc-web/src/sync/sync.js` | `pushBlobOnly` stops pushing `REMOTE_STAGING_HASH_INDEX_SHA256` |
| Flutter | `phpoc-flutter/lib/data/sync/sync_service.dart` | Delete `startPeriodicSync`/`stopPeriodicSync`/`_onPeriodicTick`/`defaultPeriodicSyncInterval`/`_periodicTimer` |
| Flutter | `phpoc-flutter/lib/features/sync/periodic_sync_coordinator.dart` + `periodic_sync_orchestrator.dart` | Delete both files |
| Flutter | `phpoc-flutter/lib/data/storage/providers.dart` | Remove `periodicSyncCoordinatorProvider` |
| CLI | `phpoc_cli/daemon.py` | Remove the 60 s `pull_check` block from `_run_event_loop` |

## Test file map (Phase 2 preview)

- Python: `tests/test_staging_hash_unification.py` (I1–I4) — hermetic; update `tests/test_staging_sync_optimization.py` (retire the F3 `.last_push_hash` assertions).
- Web: `phpoc-web/test/staging_hash_unification.mjs` (I5–I6) — hermetic.
- Flutter: update `phpoc-flutter/test/data/sync/periodic_sync_timer_test.dart` + `phpoc-flutter/test/features/periodic_sync_coordinator_wiring_test.dart` (timer removed → tests deleted/rewritten); `flutter analyze` clean (no references).
- CLI: `tests/test_daemon_event_loop.py` (D4) — hermetic (fake time / mock sync worker).

## Verification

- `PYTHONPATH=. .venv/bin/python -m pytest tests/test_staging_hash_unification.py tests/test_daemon_event_loop.py -v`
- `node --test phpoc-web/test/staging_hash_unification.mjs`
- `cd phpoc-flutter && flutter analyze && flutter test test/data/sync/ test/features/`
