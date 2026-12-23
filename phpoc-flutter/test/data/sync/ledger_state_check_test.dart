import 'dart:convert' show utf8, jsonDecode, jsonEncode;
import 'dart:typed_data';

import 'package:crypto/crypto.dart' show sha256;
import 'package:flutter_test/flutter_test.dart';
import 'package:phpoc_flutter/data/ledger/hash_index.dart';
import 'package:phpoc_flutter/services/ledger_state_check.dart';

/// Cross-client ledger state check — Phase 2 (RED).
///
/// Blueprint: docs/planning/CROSS_CLIENT_LEDGER_STATE_CHECK_PHASE1.md
///   Group A: compareHashIndexes fork taxonomy (Flutter port, snake_case)
///   Group B: checkLedgerState result shape + existence semantics
///   Group C: divergence detection (the stale cases)
///   Group D: side-effect-free / warn-and-defer
///
/// Expected: RED — `lib/data/ledger/hash_index.dart` and
/// `lib/services/ledger_state_check.dart` do not exist yet (compile-time
/// failure). Phase 3 adds `buildHashIndex`/`compareHashIndexes` (pure) +
/// `checkLedgerState` (transport-level, composes `compareHashIndexes`).

/// Canonical 6-field result (snake_case) per the blueprint.
const _keys = {
  'remote_exists', 'in_sync', 'fork_type', 'fork_index',
  'local_count', 'remote_count',
};

/// Build a fake transport `pull` callback from a map of path → bytes.
Future<Uint8List?> Function(String) _fakePull(Map<String, String?> files) {
  return (String path) async {
    final body = files[path];
    if (body == null) return null;
    return Uint8List.fromList(utf8.encode(body));
  };
}

/// JSON-encode a hash-index list and its SHA-256 sidecar, keyed by path.
Map<String, String?> _remote(List<String> hashes) {
  final json = jsonEncode(hashes);
  final digest = sha256.convert(utf8.encode(json)).toString();
  return {
    'ledger/hash_index.json': json,
    'ledger/hash_index.sha256': digest,
  };
}

void main() {
  group('A: compareHashIndexes fork taxonomy', () {
    test('A1: both empty → none', () {
      expect(compareHashIndexes([], []), {'fork_type': 'none'});
    });

    test('A2: local empty, remote non-empty → linear_remote @ 0', () {
      expect(compareHashIndexes([], ['h0']),
          {'fork_type': 'linear_remote', 'fork_index': 0});
    });

    test('A3: remote empty, local non-empty → linear_local @ 0', () {
      expect(compareHashIndexes(['h0'], []),
          {'fork_type': 'linear_local', 'fork_index': 0});
    });

    test('A4: genesis mismatch → genesis_mismatch @ 0', () {
      expect(compareHashIndexes(['a'], ['b']),
          {'fork_type': 'genesis_mismatch', 'fork_index': 0});
    });

    test('A5: divergent at shared index after genesis → divergent @ i', () {
      expect(compareHashIndexes(['a', 'c'], ['a', 'd']),
          {'fork_type': 'divergent', 'fork_index': 1});
    });

    test('A6: remote extends local → linear_remote @ len(local)', () {
      expect(compareHashIndexes(['a', 'b'], ['a', 'b', 'c']),
          {'fork_type': 'linear_remote', 'fork_index': 2});
    });

    test('A7: local extends remote → linear_local @ len(remote)', () {
      expect(compareHashIndexes(['a', 'b', 'c'], ['a', 'b']),
          {'fork_type': 'linear_local', 'fork_index': 2});
    });

    test('A8: identical → none', () {
      expect(compareHashIndexes(['a', 'b'], ['a', 'b']),
          {'fork_type': 'none'});
    });

    test('A9: null inputs treated as empty', () {
      expect(compareHashIndexes(null, ['h0']),
          {'fork_type': 'linear_remote', 'fork_index': 0});
      expect(compareHashIndexes(['h0'], null),
          {'fork_type': 'linear_local', 'fork_index': 0});
      expect(compareHashIndexes(null, null), {'fork_type': 'none'});
    });

    test('A10: output matches Python compare_hash_indexes (golden)', () {
      // Same values the Python test_ledger_remote_sync golden asserts.
      expect(compareHashIndexes(['g', 'a', 'b'], ['g', 'a', 'b', 'c']),
          {'fork_type': 'linear_remote', 'fork_index': 3});
      expect(compareHashIndexes(['g', 'a'], ['g', 'x']),
          {'fork_type': 'divergent', 'fork_index': 1});
    });
  });

  group('B: checkLedgerState result shape + existence', () {
    test('B1: result has exactly the 6 canonical keys', () async {
      final r = await checkLedgerState(
          pull: _fakePull(_remote(['g'])), localHashIndex: ['g']);
      expect(r.keys.toSet(), _keys);
    });

    test('B2: transport not configured (pull throws/absent) → '
        'remote_exists=false, fork_type=null', () async {
      final r = await checkLedgerState(
        pull: (String _) async => throw Exception('no transport'),
        localHashIndex: ['g'],
      );
      expect(r['remote_exists'], isFalse);
      expect(r['fork_type'], isNull);
      expect(r['remote_count'], 0);
      expect(r['in_sync'], isFalse);
    });

    test('B3: configured but hash_index.json missing → remote_exists=false',
        () async {
      final r = await checkLedgerState(
        pull: _fakePull({'ledger/hash_index.json': null}),
        localHashIndex: ['g'],
      );
      expect(r['remote_exists'], isFalse);
      expect(r['fork_type'], isNull);
    });

    test('B4: hash_index present → remote_exists=true', () async {
      final r = await checkLedgerState(
          pull: _fakePull(_remote(['g'])), localHashIndex: ['g']);
      expect(r['remote_exists'], isTrue);
    });

    test('B5: sha256 mismatch (tampered) → remote_exists=false', () async {
      final files = _remote(['g']);
      files['ledger/hash_index.sha256'] = '0' * 64;
      final r = await checkLedgerState(
          pull: _fakePull(files), localHashIndex: ['g']);
      expect(r['remote_exists'], isFalse);
    });

    test('B6: in_sync == true ⟺ fork_type == none', () async {
      final sync = await checkLedgerState(
          pull: _fakePull(_remote(['g', 'a'])), localHashIndex: ['g', 'a']);
      expect(sync['in_sync'], isTrue);
      expect(sync['fork_type'], 'none');

      final stale = await checkLedgerState(
          pull: _fakePull(_remote(['g', 'x'])), localHashIndex: ['g', 'a']);
      expect(stale['in_sync'], isFalse);
    });

    test('B7: local_count/remote_count reflect actual lengths', () async {
      final r = await checkLedgerState(
          pull: _fakePull(_remote(['g', 'a', 'b'])),
          localHashIndex: ['g', 'a']);
      expect(r['local_count'], 2);
      expect(r['remote_count'], 3);
    });

    test('B8: remote_exists=false ⇒ in_sync=false', () async {
      final r = await checkLedgerState(
        pull: _fakePull({'ledger/hash_index.json': null}),
        localHashIndex: ['g'],
      );
      expect(r['remote_exists'], isFalse);
      expect(r['in_sync'], isFalse);
    });
  });

  group('C: divergence detection (stale cases)', () {
    test('C1: same-length divergence → divergent, in_sync=false', () async {
      final r = await checkLedgerState(
          pull: _fakePull(_remote(['g', 'x'])), localHashIndex: ['g', 'y']);
      expect(r['fork_type'], 'divergent');
      expect(r['fork_index'], 1);
      expect(r['in_sync'], isFalse);
    });

    test('C2: remote newer → linear_remote', () async {
      final r = await checkLedgerState(
          pull: _fakePull(_remote(['g', 'a', 'b'])),
          localHashIndex: ['g', 'a']);
      expect(r['fork_type'], 'linear_remote');
    });

    test('C3: local newer → linear_local', () async {
      final r = await checkLedgerState(
          pull: _fakePull(_remote(['g', 'a'])),
          localHashIndex: ['g', 'a', 'b']);
      expect(r['fork_type'], 'linear_local');
    });

    test('C4: different genesis → genesis_mismatch', () async {
      final r = await checkLedgerState(
          pull: _fakePull(_remote(['x'])), localHashIndex: ['g']);
      expect(r['fork_type'], 'genesis_mismatch');
    });

    test('C5: identical → none, in_sync=true', () async {
      final r = await checkLedgerState(
          pull: _fakePull(_remote(['g', 'a'])), localHashIndex: ['g', 'a']);
      expect(r['fork_type'], 'none');
      expect(r['in_sync'], isTrue);
    });
  });

  group('D: side-effect-free / warn-and-defer', () {
    test('D1: only pulls hash_index paths (no block/blob writes)', () async {
      final seen = <String>[];
      await checkLedgerState(
        pull: (String path) async {
          seen.add(path);
          final f = _remote(['g']);
          final body = f[path];
          return body == null ? null : Uint8List.fromList(utf8.encode(body));
        },
        localHashIndex: ['g'],
      );
      // Only the two hash-index files are read; no block/put paths.
      expect(seen.toSet(), {'ledger/hash_index.json', 'ledger/hash_index.sha256'});
    });

    test('D2: divergence result does not mutate inputs', () async {
      final local = ['g', 'a'];
      final remote = ['g', 'x'];
      final r = await checkLedgerState(
          pull: _fakePull(_remote(remote)), localHashIndex: local);
      expect(r['fork_type'], 'divergent');
      expect(local, ['g', 'a']); // unchanged
    });

    test('D3: result carries fork_type for the caller to warn', () async {
      final r = await checkLedgerState(
          pull: _fakePull(_remote(['g', 'x'])), localHashIndex: ['g', 'y']);
      expect(r['fork_type'], 'divergent');
    });

    test('D4: idempotent — two calls equal', () async {
      final pull = _fakePull(_remote(['g', 'a']));
      final r1 = await checkLedgerState(
          pull: pull, localHashIndex: ['g', 'a']);
      final r2 = await checkLedgerState(
          pull: pull, localHashIndex: ['g', 'a']);
      expect(r1, r2);
    });
  });
}
