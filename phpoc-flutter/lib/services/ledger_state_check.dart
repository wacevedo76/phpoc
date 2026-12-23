import 'dart:convert' show utf8, jsonDecode;
import 'dart:typed_data';

import 'package:phpoc_flutter/core/utils/hash_utils.dart' show sha256Bytes;
import 'package:phpoc_flutter/data/ledger/hash_index.dart' show compareHashIndexes;

/// Cross-client ledger state check (unified "step zero" primitive).
///
/// Composes the plaintext `ledger/hash_index.json` (+ `.sha256` sidecar) pull
/// with [compareHashIndexes] into a side-effect-free 6-field result
/// (snake_case, mirroring Python `RemoteLedgerSync.check_ledger_state` and Web
/// `hash_index.js checkLedgerState`):
///
///   { remote_exists, in_sync, fork_type, fork_index, local_count, remote_count }
///
/// `remote_exists` = hash_index present AND SHA-256 valid. `in_sync` =
/// `fork_type == 'none'`. Side-effect-free: only reads the two hash-index
/// files; never writes blocks/blobs or mutates inputs.

const _hashIndexPath = 'ledger/hash_index.json';
const _hashIndexShaPath = 'ledger/hash_index.sha256';

Future<Map<String, dynamic>> checkLedgerState({
  required Future<Uint8List?> Function(String path) pull,
  required List<String>? localHashIndex,
}) async {
  final local = localHashIndex ?? <String>[];

  final Uint8List? raw;
  final Uint8List? shaRaw;
  try {
    raw = await pull(_hashIndexPath);
    shaRaw = await pull(_hashIndexShaPath);
  } catch (_) {
    return _noRemote(local);
  }

  if (raw == null || shaRaw == null) {
    return _noRemote(local);
  }

  // Verify SHA-256 integrity (tampered/corrupted → treat as "no remote").
  final actual = utf8.decode(shaRaw).trim();
  if (sha256Bytes(raw) != actual) {
    return _noRemote(local);
  }

  final List<dynamic> remote;
  try {
    remote = jsonDecode(utf8.decode(raw)) as List<dynamic>;
  } catch (_) {
    return _noRemote(local);
  }

  final remoteHashes = remote.whereType<String>().toList();
  final cmp = compareHashIndexes(local, remoteHashes);
  return {
    'remote_exists': true,
    'in_sync': cmp['fork_type'] == 'none',
    'fork_type': cmp['fork_type'],
    'fork_index': cmp['fork_index'],
    'local_count': local.length,
    'remote_count': remoteHashes.length,
  };
}

Map<String, dynamic> _noRemote(List<String> local) => <String, dynamic>{
      'remote_exists': false,
      'in_sync': false,
      'fork_type': null,
      'fork_index': null,
      'local_count': local.length,
      'remote_count': 0,
    };

/// Decide the reconcile action for a `checkLedgerState` result.
///
/// Warn-and-defer semantics (directive point 3/4):
///   * no remote / in-sync → `'none'`
///   * `linear_remote` → `'pull'` (auto) or `'warn'` (toggle off)
///   * `linear_local`  → `'push'` (auto) or `'warn'` (toggle off)
///   * `divergent` / `genesis_mismatch` → `'warn'` (never auto-merge)
String ledgerReconcileAction(
  Map<String, dynamic> state, {
  required bool autoReconcile,
}) {
  if (state['remote_exists'] != true) return 'none';
  if (state['in_sync'] == true) return 'none';
  switch (state['fork_type']) {
    case 'linear_remote':
      return autoReconcile ? 'pull' : 'warn';
    case 'linear_local':
      return autoReconcile ? 'push' : 'warn';
    default:
      return 'warn'; // divergent / genesis_mismatch
  }
}
