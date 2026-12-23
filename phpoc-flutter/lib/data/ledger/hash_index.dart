import 'helpers.dart' show getBlockHash;

/// Hash Index — fork detection for incremental ledger sync (Flutter port).
///
/// Mirrors Python `domain/ledger/remote_sync.py` `compare_hash_indexes` and
/// Web `phpoc-web/src/sync/hash_index.js` (`buildHashIndex` /
/// `compareHashIndexes`). The hash index is an array of block seals
/// (`block_hash`/`day_hash`/`month_hash`/`year_hash`) in chain order.
///
/// Return shape is **snake_case** (`fork_type`/`fork_index`), matching the
/// Python comparator and the cross-client `checkLedgerState` contract.

/// Build a hash index array from a ledger chain (mirrors Web `buildHashIndex`).
///
/// Maps each block to its seal hash via [getBlockHash]; index N corresponds
/// to block[N]. Empty for an empty chain.
List<String> buildHashIndex(List<Map<String, dynamic>> chain) {
  if (chain.isEmpty) return const <String>[];
  return chain.map(getBlockHash).toList();
}

/// Compare local and remote hash indexes to detect fork type (mirrors Python
/// `compare_hash_indexes` / Web `compareHashIndexes`, snake_case).
///
/// Fork types: `none`, `linear_remote`, `linear_local`, `divergent`,
/// `genesis_mismatch` (+ `fork_index` when applicable). Null inputs are
/// treated as empty arrays.
Map<String, dynamic> compareHashIndexes(
  List<String>? local,
  List<String>? remote,
) {
  final l = local ?? <String>[];
  final r = remote ?? <String>[];

  if (l.isEmpty && r.isEmpty) return {'fork_type': 'none'};
  if (l.isEmpty) return {'fork_type': 'linear_remote', 'fork_index': 0};
  if (r.isEmpty) return {'fork_type': 'linear_local', 'fork_index': 0};
  if (l[0] != r[0]) return {'fork_type': 'genesis_mismatch', 'fork_index': 0};

  final minLen = l.length < r.length ? l.length : r.length;
  for (var i = 1; i < minLen; i++) {
    if (l[i] != r[i]) return {'fork_type': 'divergent', 'fork_index': i};
  }

  if (r.length > l.length) {
    return {'fork_type': 'linear_remote', 'fork_index': l.length};
  }
  if (l.length > r.length) {
    return {'fork_type': 'linear_local', 'fork_index': r.length};
  }

  return {'fork_type': 'none'};
}
