import 'dart:convert' show json;

import 'package:flutter_test/flutter_test.dart';
import 'package:phpoc_flutter/core/crypto/crypto_service.dart';
import 'package:phpoc_flutter/data/storage/database.dart';
import 'package:phpoc_flutter/data/sync/staging_hash.dart';
import 'package:phpoc_flutter/data/sync/staging_store.dart';
import 'package:phpoc_flutter/data/sync/sync_service.dart';

/// SR-11 — `encrypted_fields` scope-key leak (Phase 2, RED).
///
/// Blueprint: docs/planning/flutter/SR10_SR11_PARITY_PHASE1.md
///   Group F: canonical activity map carries no scope keys (F1–F4)
///   Group G: staging hash parity restored (G1–G2)
///   Group H: scope stays out-of-band (H1–H4)
///   Group I: modify keeps scope out-of-band (I1–I2)
///
/// Decision: Option 3 — remove the `encrypted_fields` leak from the canonical
/// form; the per-field scope stays Flutter-local / out-of-band (top-level row
/// field), exactly like `has_encrypted_fields` already is.
///
/// Expected: RED — `dtoToCanonicalRow` currently emits `encrypted_fields` into
/// the canonical `activity` map (SR-02 B7), and `_buildActivityData` writes
/// scope keys into the local activity blob.

const _mkHex = '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f';

// Python-computed golden (domain/staging/row_merge.py) for the scoped row DTO
// below — the canonical 15-key activity map WITHOUT any scope key, and the
// resulting staging hash.
const _goldenActivity =
    '{"title":"Scoped","start_epoch":1700000000000,"end_epoch":null,'
    '"duration":0,"tags":[],"comment":"note","media":[],"entry_id":"a1",'
    '"is_active":false,"is_paused":false,"pauses":[],"metadata":{},'
    '"device_uuid":"dev1","end_device_uuid":"","block_index":null}';
const _goldenHash = 'aaa9f5bf50b969aa1299ea3bfc7155dd39cd6a7121b931f91073acd8139f5a21';

const _pinnedKeys = <String>{
  'title', 'start_epoch', 'end_epoch', 'duration', 'tags', 'comment', 'media',
  'entry_id', 'is_active', 'is_paused', 'pauses', 'metadata', 'device_uuid',
  'end_device_uuid', 'block_index',
};

Map<String, dynamic> _scopedDto() => <String, dynamic>{
      'activity_id': 'a1',
      'entry_id': 'a1',
      'title': 'Scoped',
      'start_epoch': 1700000000000,
      'duration': 0,
      'tags': <String>[],
      'comment': 'note',
      'is_active': false,
      'is_paused': false,
      'pauses': <dynamic>[],
      'metadata': <String, dynamic>{},
      'device_uuid': 'dev1',
      'encrypted_fields': <String>['comment', 'title'],
      'has_encrypted_fields': true,
    };

class _FakeStorage {
  final Map<String, dynamic> _data = {};
  Future<dynamic> get(String key) async => _data[key];
  Future<void> set(String key, dynamic value) async => _data[key] = value;
  Future<void> remove(String key) async => _data.remove(key);
}

Future<SyncService> _makeSync() async {
  final crypto = CryptoService();
  await crypto.initialize();
  crypto.setMasterKey(_mkHex);
  return SyncService(
    storage: _FakeStorage(),
    crypto: crypto,
    stagingStore: StagingStore(AppDatabase.inMemory()),
  );
}

Map<String, dynamic> _activity(Map<String, dynamic> row) =>
    json.decode(row['activity'] as String) as Map<String, dynamic>;

void main() {
  group('F: canonical activity map carries no scope keys', () {
    test('F1: dtoToCanonicalRow drops encrypted_fields', () {
      final row = dtoToCanonicalRow(_scopedDto(), deviceId: 'dev1', now: 0);
      final act = json.decode(row['activity']) as Map<String, dynamic>;
      expect(act.containsKey('encrypted_fields'), isFalse);
    });

    test('F2: dtoToCanonicalRow drops has_encrypted_fields', () {
      final row = dtoToCanonicalRow(_scopedDto(), deviceId: 'dev1', now: 0);
      final act = json.decode(row['activity']) as Map<String, dynamic>;
      expect(act.containsKey('has_encrypted_fields'), isFalse);
    });

    test('F3: canonical activity keys are exactly the pinned 15', () {
      final row = dtoToCanonicalRow(_scopedDto(), deviceId: 'dev1', now: 0);
      final act = json.decode(row['activity']) as Map<String, dynamic>;
      expect(act.keys.toSet(), _pinnedKeys);
    });

    test('F4: scoped row activity string is byte-identical to Python golden',
        () {
      final row = dtoToCanonicalRow(_scopedDto(), deviceId: 'dev1', now: 0);
      expect(row['activity'], _goldenActivity);
    });
  });

  group('G: staging hash parity restored', () {
    test('G1: rows differing only in scope hash identically', () {
      final scoped = dtoToCanonicalRow(_scopedDto(), deviceId: 'dev1', now: 0);
      final plain = Map<String, dynamic>.from(_scopedDto())
        ..remove('encrypted_fields')
        ..remove('has_encrypted_fields');
      final unscoped = dtoToCanonicalRow(plain, deviceId: 'dev1', now: 0);
      expect(
        computeStagingHash([scoped]),
        computeStagingHash([unscoped]),
      );
    });

    test('G2: scoped row hash equals the Python golden digest', () {
      final row = dtoToCanonicalRow(_scopedDto(), deviceId: 'dev1', now: 0);
      expect(computeStagingHash([row]), _goldenHash);
    });
  });

  group('H: scope stays out-of-band (local)', () {
    test('H1: capture keeps encrypted_fields at the row top level', () async {
      final svc = await _makeSync();
      final id = await svc.capture(
          title: 'Scoped', encryptFields: {'title'});
      final row = await svc.stagingStore.getRow(id);
      expect(row!['encrypted_fields'], ['title']);
    });

    test('H2: capture leaves the activity blob free of scope keys', () async {
      final svc = await _makeSync();
      final id = await svc.capture(
          title: 'Scoped', encryptFields: {'title'});
      final row = await svc.stagingStore.getRow(id);
      final act = _activity(row!);
      expect(act.containsKey('encrypted_fields'), isFalse);
      expect(act.containsKey('has_encrypted_fields'), isFalse);
    });

    test('H3: capture keeps the backward-compat flag at top level', () async {
      final svc = await _makeSync();
      final id = await svc.capture(
          title: 'Scoped', encryptFields: {'title'});
      final row = await svc.stagingStore.getRow(id);
      expect(row!['has_encrypted_fields'], isTrue);
    });

    test('H4: empty encryptFields clears scope everywhere', () async {
      final svc = await _makeSync();
      final id = await svc.capture(title: 'Plain', encryptFields: {});
      final row = await svc.stagingStore.getRow(id);
      expect(row!['encrypted_fields'], isNull);
      expect(row['has_encrypted_fields'], isNull);
      final act = _activity(row);
      expect(act.containsKey('encrypted_fields'), isFalse);
      expect(act.containsKey('has_encrypted_fields'), isFalse);
    });
  });

  group('I: modify keeps scope out-of-band', () {
    test('I1: modify updates top-level scope, leaves blob clean', () async {
      final svc = await _makeSync();
      final id = await svc.capture(title: 'Scoped', encryptFields: {'title'});
      await svc.modify(id, {}, encryptFields: {'comment'});
      final row = await svc.stagingStore.getRow(id);
      expect(row!['encrypted_fields'], ['comment']);
      final act = _activity(row);
      expect(act.containsKey('encrypted_fields'), isFalse);
      expect(act.containsKey('has_encrypted_fields'), isFalse);
    });

    test('I2: empty encryptFields in modify clears top-level scope', () async {
      final svc = await _makeSync();
      final id = await svc.capture(title: 'Scoped', encryptFields: {'title'});
      await svc.modify(id, {}, encryptFields: {});
      final row = await svc.stagingStore.getRow(id);
      expect(row!['encrypted_fields'], isNull);
      expect(row['has_encrypted_fields'], isNull);
    });
  });
}
