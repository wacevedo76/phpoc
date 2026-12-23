/**
 * Hash Index — data structure and fork detection for incremental sync.
 *
 * Provides:
 *   buildHashIndex(chain)    → string[] — extracts block seals in chain order
 *   compareHashIndexes(l,r)  → { forkType, forkIndex } — detects divergence
 *
 * The hash index is an array of block seals (day_hash, month_hash, or
 * year_hash) in chain order. It enables GenesisGate to skip pulling
 * the full remote chain when ledgers are already in sync (Tier 1) and
 * to detect fork points for incremental pulls (Tier 2).
 *
 * Architecture: ONBOARDING_UNLOCK_REAUTH_SPEEDUP_STRATEGY.md
 */

import { getBlockHash } from '../ledger/utils.js';
import { sha256Hex } from '../crypto/sha256.js';

/**
 * Build a hash index array from a ledger chain.
 *
 * Maps each block to its seal hash (day_hash for day/genesis blocks,
 * month_hash for month_summary blocks, year_hash for year_summary blocks).
 * Preserves chain order — index N corresponds to block[N].
 *
 * @param {object[]} chain - Ledger chain (array of block dicts).
 * @returns {string[]} Array of seal hashes in chain order. Empty if null/empty.
 */
export function buildHashIndex(chain) {
  if (!chain || !Array.isArray(chain)) return [];
  return chain.map(block => getBlockHash(block));
}

/**
 * Compare local and remote hash indexes to detect fork type.
 *
 * Walks both arrays element-by-element until a mismatch is found.
 * Handles null inputs defensively (treated as empty arrays).
 *
 * Fork types:
 *   'none'             — identical (or both empty)
 *   'linear_remote'    — remote extends local (common prefix + extra blocks)
 *   'linear_local'     — local extends remote (common prefix + extra blocks)
 *   'divergent'        — mismatch at a shared index after genesis
 *   'genesis_mismatch' — mismatch at index 0 (different genesis)
 *
 * @param {string[]|null} local - Local hash index (array of hex seal hashes).
 * @param {string[]|null} remote - Remote hash index (array of hex seal hashes).
 * @returns {{ forkType: string, forkIndex?: number }}
 */
export function compareHashIndexes(local, remote) {
  // Defensive: treat null as empty
  const l = local || [];
  const r = remote || [];

  // Both empty → same
  if (l.length === 0 && r.length === 0) {
    return { forkType: 'none' };
  }

  // One side empty → linear extension
  if (l.length === 0) {
    return { forkType: 'linear_remote', forkIndex: 0 };
  }
  if (r.length === 0) {
    return { forkType: 'linear_local', forkIndex: 0 };
  }

  // Genesis mismatch check (index 0)
  if (l[0] !== r[0]) {
    return { forkType: 'genesis_mismatch', forkIndex: 0 };
  }

  // Walk common prefix — find first differing index
  const minLen = Math.min(l.length, r.length);
  for (let i = 1; i < minLen; i++) {
    if (l[i] !== r[i]) {
      return { forkType: 'divergent', forkIndex: i };
    }
  }

  // No divergence in shared range — check for linear extension
  if (r.length > l.length) {
    return { forkType: 'linear_remote', forkIndex: l.length };
  }
  if (l.length > r.length) {
    return { forkType: 'linear_local', forkIndex: r.length };
  }

  // Identical
  return { forkType: 'none' };
}

const REMOTE_HASH_INDEX = 'ledger/hash_index.json';
const REMOTE_HASH_INDEX_SHA256 = 'ledger/hash_index.sha256';

/**
 * Unified cross-client ledger state check (side-effect-free step zero).
 *
 * Pulls the plaintext `ledger/hash_index.json` (+ `.sha256` sidecar), verifies
 * integrity, compares against the local chain, and returns the canonical
 * snake_case 6-field result:
 *
 *   { remote_exists, in_sync, fork_type, fork_index, local_count, remote_count }
 *
 * `remote_exists` = hash index present AND SHA-256 valid. `in_sync` =
 * `fork_type === 'none'`. Reads only the two hash-index files — never writes
 * blocks/blobs. Maps `compareHashIndexes`' camelCase to snake_case.
 *
 * @param {object} remoteTransport - transport with `pull(path)` → Uint8Array|null.
 * @param {object[]} localChain - local ledger chain (array of block dicts).
 * @returns {Promise<object>} snake_case 6-field result.
 */
export async function checkLedgerState(remoteTransport, localChain) {
  const local = buildHashIndex(localChain);
  const noRemote = {
    remote_exists: false,
    in_sync: false,
    fork_type: null,
    fork_index: null,
    local_count: local.length,
    remote_count: 0,
  };

  let raw;
  let shaRaw;
  try {
    raw = await remoteTransport.pull(REMOTE_HASH_INDEX);
    shaRaw = await remoteTransport.pull(REMOTE_HASH_INDEX_SHA256);
  } catch (_) {
    return noRemote;
  }

  if (raw == null || shaRaw == null) {
    return noRemote;
  }

  const json = new TextDecoder().decode(raw);
  const sidecar = new TextDecoder().decode(shaRaw).trim().toLowerCase();
  if (sha256Hex(json) !== sidecar) {
    return noRemote;
  }

  let remote;
  try {
    remote = JSON.parse(json);
  } catch (_) {
    return noRemote;
  }
  if (!Array.isArray(remote)) {
    return noRemote;
  }

  const cmp = compareHashIndexes(local, remote);
  return {
    remote_exists: true,
    in_sync: cmp.forkType === 'none',
    fork_type: cmp.forkType,
    fork_index: cmp.forkIndex ?? null,
    local_count: local.length,
    remote_count: remote.length,
  };
}

/**
 * Decide the reconcile action for a `checkLedgerState` result (warn-and-defer).
 *
 *   'none' / in-sync → 'none'
 *   'linear_remote'   → 'pull' (auto) or 'warn' (toggle off)
 *   'linear_local'    → 'push' (auto) or 'warn' (toggle off)
 *   'divergent' / 'genesis_mismatch' → 'warn' (never auto-merge)
 *
 * @param {object} state - a `checkLedgerState` result.
 * @param {boolean} [autoReconcile=true] - the `auto_reconcile_ledger` toggle.
 * @returns {'none'|'pull'|'push'|'warn'}
 */
export function reconcileAction(state, autoReconcile = true) {
  if (state.remote_exists !== true) return 'none';
  if (state.in_sync === true) return 'none';
  if (state.fork_type === 'linear_remote') return autoReconcile ? 'pull' : 'warn';
  if (state.fork_type === 'linear_local') return autoReconcile ? 'push' : 'warn';
  return 'warn'; // divergent / genesis_mismatch
}
