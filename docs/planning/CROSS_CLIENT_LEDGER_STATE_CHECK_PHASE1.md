# Cross-Client Ledger State Check — Phase 1 (Test Exploration)

> **Plan:** `CROSS_CLIENT_LEDGER_STATE_CHECK_PLAN.md` (investigation, 5 questions resolved)
> **Purpose:** Blueprint of all needed test assertions before writing any test code.
> **Status:** 🔜 Phase 1 (test exploration)
> **Next Phase:** Phase 2 (RED)

## Decisions (resolved before blueprint)

| # | Question | Decision |
|---|---|---|
| 1 | Scope | One shared `checkLedgerState()` primitive (hash-index based, side-effect-free); all three clients call it as "step zero" |
| 2 | When | Auto on launch/unlock/ownership-handoff (Web + Flutter); CLI = `ph status` / `ph check` + inline at sync |
| 3 | Divergence | **Warn-and-defer** (non-destructive). Merge stays a separate explicit action, never auto-run from the check |
| 4 | Background reconcile | **Automatic by default, user-configurable** via `auto_reconcile_ledger` (default `true`) |
| 5 | "Remote exists" | Two-step: (a) transport+key configured → (b) `ledger/hash_index.json` present & SHA-256-valid |

## Canonical contract (the shared primitive)

```
checkLedgerState() → {
  remote_exists : bool,      // transport+key configured AND hash_index present+valid
  in_sync       : bool,      // fork_type == 'none'
  fork_type     : 'none'|'linear_remote'|'linear_local'|'divergent'|'genesis_mismatch' | null,
  fork_index    : int | null,
  local_count   : int,       // len(local hash index)
  remote_count  : int,       // len(remote hash index); 0 when remote doesn't exist
}
```

- **Canonical field casing = snake_case** (matches Python `compare_hash_indexes` + PHPSPEC). Web's existing
  `compareHashIndexes` returns camelCase (`forkType`/`forkIndex`) — the new primitive maps it to snake_case.
- `remote_exists == false` ⇒ `in_sync == false`, `fork_type == null`, `fork_index == null`, `remote_count == 0`.
- The comparator logic is **already byte-identical** in Python (`compare_hash_indexes`, snake) and Web
  (`compareHashIndexes`, camel); **Flutter has none** (only length-based `pullRemoteHasMore`) — the Flutter
  port is the primary new code.

## Architecture Overview

**Python** — `RemoteLedgerSync` already has `pull_hash_index()` (returns `{hashes, sha256}` or `None` on
missing/tampered), `compare_hash_indexes(l, r)`, and `_list_remote_block_indices()`. The new
`check_ledger_state()` method composes them: pull → compare → build the 6-field result. Wired into
`core/sync/orchestrator.py` `_sync_ledger_blocks()` (step zero) + a new `ph status`/`ph check` subcommand
in `main.py`.

**Web** — `hash_index.js` has `buildHashIndex(chain)` + `compareHashIndexes(l, r)` (camel). Add a
`checkLedgerState()` (map camel→snake, add existence + counts) and call it at launch/handoff in place of the
length-gated `_pullLedgerOnHandoff` (`sync.js`) and as a standalone pre-flight (`GenesisGate` already runs
Tier-1/Tier-2 but is not a standalone state check).

**Flutter** — new `lib/data/ledger/hash_index.dart` (pure `buildHashIndex` + `compareHashIndexes`, mirroring
Web `hash_index.js`, using existing `getBlockHash` from `helpers.dart`) + a transport-level `checkLedgerState`
(composes the existing `pull('ledger/hash_index.json')` fetch with the comparator). Replaces the length-only
`pullRemoteHasMore` freshness path (`chain_transport_helpers.dart` / `ledger_pull_service.dart`).

**Config toggle** — `auto_reconcile_ledger` (default `true`): CLI `config_manager.py` · Web localStorage ·
Flutter `AppPreferences`. Governs the *point-4 reconcile* (pull-newer-remote / push-newer-local), NOT the
side-effect-free check.

## Test Groups

### Group A: `compareHashIndexes` fork taxonomy (Flutter port + cross-client parity) — 10
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| A1 | `([],[])` → `none` | Both empty | Matches Python/Web `compare_hash_indexes` |
| A2 | `([], [h])` → `linear_remote` @ 0 | Remote-only | Empty local = remote extends |
| A3 | `([h], [])` → `linear_local` @ 0 | Local-only | Empty remote = local extends |
| A4 | `[a,…]` vs `[b,…]` → `genesis_mismatch` @ 0 | Different genesis | Index 0 mismatch |
| A5 | shared prefix then `[a,c]` vs `[a,d]` → `divergent` @ 1 | Mid-chain divergence | The stale case |
| A6 | `[a,b]` vs `[a,b,c]` → `linear_remote` @ 2 | Remote extends | Common prefix + extra |
| A7 | `[a,b,c]` vs `[a,b]` → `linear_local` @ 2 | Local extends | Common prefix + extra |
| A8 | identical arrays → `none` | In sync | No divergence |
| A9 | `null` inputs treated as empty | Defensive | Python/Web both do this |
| A10 | Flutter output == Python `compare_hash_indexes` output for a shared fixture | Cross-client byte-parity | The comparator must be identical across clients |

### Group B: `checkLedgerState()` result shape + existence semantics — 8
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| B1 | Result has exactly the 6 canonical keys | Contract closure | The shared shape |
| B2 | transport/key not configured → `remote_exists=false`, `fork_type=null`, `remote_count=0` | Existence gate (a) | Directive point 1 |
| B3 | configured but `hash_index.json` missing → `remote_exists=false` | Existence gate (b) | Block files don't exist |
| B4 | `hash_index.json` present → `remote_exists=true` | Positive existence | Remote implemented |
| B5 | `hash_index.sha256` mismatch (tampered) → `remote_exists=false` | Integrity | `pull_hash_index` returns None |
| B6 | `in_sync == true` ⟺ `fork_type == 'none'` | In-sync semantics | Directive point 2 |
| B7 | `local_count == len(local)`, `remote_count == len(remote)` | Count correctness | For the UI warning |
| B8 | `remote_exists=false` ⇒ `in_sync=false` | Invariant | No remote = not in sync |

### Group C: divergence detection (the "stale when switching clients" cases) — 5
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| C1 | **same-length divergence** (local `[a,c]`, remote `[a,d]`) → `divergent`, `in_sync=false` | The core gap | Flutter length-only + Web length-gated both miss this |
| C2 | remote has more blocks, same prefix → `linear_remote` | Remote newer | Directive point 4 pull |
| C3 | local has more blocks, same prefix → `linear_local` | Local newer | Directive point 4 push |
| C4 | different genesis → `genesis_mismatch` | Incompatible chains | Must not merge |
| C5 | identical → `none`, `in_sync=true` | Goal met | Directive point 2 no-op |

### Group D: side-effect-free / warn-and-defer — 4
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| D1 | `checkLedgerState` performs **no block/blob writes** (only `hash_index` GET) | Non-destructive | Directive point 3 warn, don't touch |
| D2 | divergence result does **not** mutate local chain or remote | No auto-merge | Merge stays explicit |
| D3 | result carries `fork_type` so the caller can render a warning | Warn surfacing | The warning is the caller's job |
| D4 | two consecutive calls return equal results | Idempotent | Safe pre-flight |

### Group E: per-client wiring (when it runs) — 6
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| E1 | CLI `ph status` (or `ph check`) prints `remote_exists`/`in_sync`/`fork_type`/counts | CLI command | Directive point 2 (CLI) |
| E2 | CLI sync path calls `check_ledger_state()` before block pull/push | Step zero | Reuse the primitive at sync |
| E3 | Web launch/handoff calls `checkLedgerState` (replaces length-gated `_pullLedgerOnHandoff`) | Web pre-flight | Directive point 2 (Web) |
| E4 | Web same-length divergence → surfaces a warning (not silently skipped) | Web gap closed | Length-gate hid it |
| E5 | Flutter launch/handoff calls `checkLedgerState` (replaces `pullRemoteHasMore`) | Flutter pre-flight | Directive point 2 (Flutter) |
| E6 | Flutter same-length divergence → surfaces a warning | Flutter gap closed | Length-only hid it |

### Group F: config toggle `auto_reconcile_ledger` — 4
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| F1 | default is `true` | Automatic by default | Directive point 4 |
| F2 | `true` → auto reconcile (pull newer remote / push newer local) | Auto behavior | Directive point 4 |
| F3 | `false` → warn only, no auto push/pull | User-configurable off | Directive point 4 |
| F4 | toggle persists (CLI config · Web settings · Flutter prefs) | Durability | Config contract |

## Summary

- **Total assertions: 37** across groups A–F.
- **Production code (Phase 3):**
  - Python: `domain/ledger/remote_sync.py` `check_ledger_state()`; `core/sync/orchestrator.py` wiring; `main.py` `ph status`/`ph check`; `security/config_manager.py` `auto_reconcile_ledger` default.
  - Web: `phpoc-web/src/sync/hash_index.js` `checkLedgerState()`; `sync.js` handoff wiring; settings toggle.
  - Flutter: new `lib/data/ledger/hash_index.dart` (`buildHashIndex` + `compareHashIndexes`); `checkLedgerState` in the pull service; `AppPreferences` toggle.
- **Cross-client parity:** canonical return shape is snake_case; golden fixtures shared across Python/Web/Flutter (mirrors the ADR-034 staging-hash parity gate pattern).

## Non-blocking follow-ups (out of scope here)

- **Flutter runtime staging-hash is non-canonical** (logged in `SESSION_HANDOFF.md`; orthogonal — that is the *staging* hash, this feature uses the *ledger* hash index).
- **Proper cross-client per-field encryption** (SR-11 Option 1; logged in `BACKLOG.md`).
- **Web/Flutter merge wiring** — warn-and-defer surfaces the fork; actually *offering* the merge in Web/Flutter is deferred (CLI already has the `[M]erge/[S]kip/[C]ancel` prompt).
