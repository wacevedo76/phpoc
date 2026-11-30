# Cross-Client Ledger State Check (stale-ledger detection) — Plan & Findings

> **Status:** 🔍 INVESTIGATION (2026-12) — mechanism confirmed to exist; gap + open questions recorded. No code changes yet.
> **Driver:** Ledger becomes stale when switching between the three clients (CLI / Web / Flutter). User wants a mechanism that detects and reconciles local↔remote ledger state before work proceeds.

## User's directive (4 points)

1. Check that a remote ledger exists.
2. Check the local ledger is in sync with the remote ledger. If identical → nothing happens (goal met).
3. Compare local vs remote; if they diverge at any point → **display a warning to the user**.
4. If no divergence but not in sync: if remote is newer → **pull and replace local**; if local is newer → **push local to remote**. This ledger-sync stage must be **non-blocking / background** for Flutter and Web (CLI inline is acceptable if background is infeasible).

## Investigation result: the mechanism ALREADY EXISTS (the hash index)

Every client already writes a **plaintext `ledger/hash_index.json`** (+ `ledger/hash_index.sha256` sidecar) to the remote, alongside the obfuscated per-block files (`ledger/blocks/NNNNNN.json`). It is an array of block seals (`block_hash`/`day_hash`/`month_hash`/`year_hash`) in chain order — cheap to fetch (1–2 GETs), deterministic across clients (byte-identical seal extraction is already CCS-verified), and requires no decryption.

The fork taxonomy is already defined identically in Python + Web:
`none`, `linear_remote`, `linear_local`, `divergent`, `genesis_mismatch` (+ `fork_index`).

### Existing components per client

| Client | State-check / divergence primitive | Location |
|---|---|---|
| **Python (CLI)** | `RemoteLedgerSync.compare_hash_indexes(l, r)` → `{fork_type, fork_index}`; `pull_hash_index()` / `push_hash_index()` / `get_remote_block_count()` / `pull_block_by_index()` / `pull_full_chain()`; Tier-1 (SHA-256) + Tier-2 (fork) fast path inside `_sync_ledger_blocks()` | `domain/ledger/remote_sync.py`, `core/sync/orchestrator.py` |
| **Web** | `compareHashIndexes(l, r)` (identical 5-fork logic); `GenesisGate.check()` Tier-1 SHA-256 + Tier-2; `_pullLedgerOnHandoff()` on ownership handoff | `phpoc-web/src/sync/hash_index.js`, `genesis_gate.js`, `sync.js` |
| **Flutter** | `pullRemoteHasMore()` (length-only freshness); `reconcileChainCore()` (full-chain element-by-element conflict detection → `conflictedIndices`) | `lib/services/ledger_pull_service.dart`, `lib/data/ledger/chain_reconcile.dart` |

### Mapping directive → existing capability

| Directive point | Existing? | Notes |
|---|---|---|
| 1. Remote exists | ✅ | `pull_hash_index()` → `None`, `_list_remote_block_indices()`, `get_remote_block_count()` |
| 2. In sync → no-op | ✅ | Tier-1 SHA-256 match / `fork_type == 'none'` |
| 3. Divergence → warn | ⚠️ partial | `compare_hash_indexes` detects it (Python + Web); Flutter only detects same-index divergence after a full chain pull |
| 4. Pull newer remote / push newer local, background | ⚠️ partial | direction handled (`linear_remote`→pull, `linear_local`→push) in Python + Web; not uniformly wired as a background pre-flight |

## The gap (why "stale when switching clients" is not yet solved)

The primitive exists but is **not wired uniformly as a cheap, non-destructive "check state" step**:

- **Flutter's freshness check is length-only** (`pullRemoteHasMore` compares `hashIndex.length - localBlockCount`). It **cannot detect divergence where local and remote have the same block count but different content** — exactly the stale-when-switching case. Flutter only catches same-index divergence via `reconcileChainCore`, which requires pulling the **entire** remote chain first. Flutter has **no hash-index-based comparator** (`compareHashIndexes` equivalent).
- **Web's handoff pull (`_pullLedgerOnHandoff`) is length-gated** (`remoteCount <= localCount → return`), so it silently skips same-length divergence. `compareHashIndexes` exists and is used in `GenesisGate.check()`, but not as a standalone startup/handoff state check.
- **No single cross-client "check state" primitive.** The clean `compare_hash_indexes` logic is `static` in Python/Web but inlined into `_sync_ledger_blocks()` (Python) / `GenesisGate.check()` (Web). There is no shared "pull remote hash index → compare → return `{remote_exists, in_sync, fork_type, fork_index, local_count, remote_count}`" operation all three clients call as step zero.

## Open clarifying questions (for the next session)

1. **Scope of the new primitive** — one shared "check ledger sync state" operation (returns `{remote_exists, in_sync, fork_type, fork_index, local_count, remote_count}`) that all three clients call, or per-client wiring reusing each client's existing comparator?
2. **When it runs** — automatically on app launch / unlock / ownership-handoff (Web + Flutter), and CLI as a `ph status`/`ph check` command (no persistent background)? Or only piggyback on the existing sync path?
3. **Divergence behavior (point 3)** — you said "display a warning." The current Python path goes further: on same-genesis divergence it **interactively offers a merge**. Should the new mechanism be **non-destructive warning + defer** (keep local, touch nothing on remote, surface the fork), or keep the merge offer where it exists?
4. **Point 4 background trigger** — confirm: auto-background reconcile on launch (Flutter/Web); CLI inline at sync time (as today). Should a *push* of a newer local also be automatic, or gated on user confirmation?
5. **"Remote exists" semantics (point 1)** — "remote ledger has been implemented" = *block files exist on remote*, or *this device has remote sync configured* (transport + master key + API key)? These are two different gates.

## Recommended direction (unconfirmed)

Extract a cross-client `checkLedgerState()` primitive (hash-index based, **no side effects**), wire it as a pre-flight at launch/handoff in Web + Flutter and as a `ph status`-style command + sync-time check in CLI, and make divergence **warn-and-defer** rather than an implicit merge.

## References

- Hash index I/O + compare: `domain/ledger/remote_sync.py` (`RemoteLedgerSync.compare_hash_indexes`, `pull_hash_index`, `push_hash_index`)
- Orchestration fast paths: `core/sync/orchestrator.py` (`_sync_ledger_blocks`, `_try_ledger_merge`, `_is_same_genesis`)
- Web comparator + gate: `phpoc-web/src/sync/hash_index.js`, `phpoc-web/src/sync/genesis_gate.js`, `phpoc-web/src/sync/sync.js` (`_pullLedgerOnHandoff`, `pushLedgerBlocks`)
- Flutter freshness + reconcile: `phpoc-flutter/lib/services/ledger_pull_service.dart`, `phpoc-flutter/lib/data/ledger/chain_reconcile.dart`
- Protocol: `docs/reference/CROSS_CLIENT_STAGE_SYNCING_REFERENCE.md` §12 (hash-index tiers, ADR-030 handoff rule #11)
- Design directives: `docs/design/TOP_LEVEL_DIRECTIVES.md` (D1–D11 — **read before planning any code change**)
