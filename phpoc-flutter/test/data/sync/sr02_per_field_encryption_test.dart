import 'dart:convert' show json;

import 'package:flutter_test/flutter_test.dart';
import 'package:phpoc_flutter/core/crypto/crypto_service.dart';
import 'package:phpoc_flutter/data/storage/database.dart';
import 'package:phpoc_flutter/data/sync/staging_hash.dart';
import 'package:phpoc_flutter/data/sync/staging_store.dart';
import 'package:phpoc_flutter/data/sync/sync_service.dart';

/// SR-02 Flutter per-field encryption — Phase 2 (RED) sync-side tests.
///
/// Blueprint: docs/planning/flutter/SR02_PER_FIELD_ENCRYPTION_PHASE1.md
///   Group A: Capture — per-field scope preserved (9)
///   Group B: Staging storage — scope round-trips (B1/B2/B3/B5/B6/B7; B4 is
///            already covered by test/data/sync/local_cache_test.dart A2/A4)
///   Group F: Display [encrypted] + blind index (F1–F4)
///
/// Expected: RED — `sync_service.dart` `_buildActivityData()`/`capture()`/
/// `modify()` drop the `Set<String> encryptFields` into a bare
/// `has_encrypted_fields` boolean, so every assertion that requires an
/// `encrypted_fields` scope in the activity blob or staging row fails.

const _mkHex = '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f';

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

class _FakeStorage {
  final Map<String, dynamic> _data = {};
  Future<dynamic> get(String key) async => _data[key];
  Future<void> set(String key, dynamic value) async => _data[key] = value;
  Future<void> remove(String key) async => _data.remove(key);
  dynamic readIndex() => _data['index'];
  void writeIndex(dynamic data) => _data['index'] = data;
  List<Map<String, dynamic>> readBlocks() =>
      (_data['blocks'] as List?)?.cast<Map<String, dynamic>>() ?? [];
  void appendBlocks(List blocks) {
    _data.putIfAbsent('blocks', () => []);
    (_data['blocks'] as List).addAll(blocks);
  }

  List truncate(int keepCount) {
    final blocks = (_data['blocks'] as List?) ?? [];
    final removed = List.from(blocks.sublist(keepCount));
    _data['blocks'] = List.from(blocks.sublist(0, keepCount));
    return removed;
  }

  int getBlockCount() => (_data['blocks'] as List?)?.length ?? 0;
  Map<String, dynamic>? getLastBlock() {
    final blocks = _data['blocks'] as List?;
    if (blocks == null || blocks.isEmpty) return null;
    return blocks.last as Map<String, dynamic>;
  }

  List? readEntries() => _data['entries'] as List?;
  void writeEntries(List entries) => _data['entries'] = entries;
}

/// Decode the activity JSON blob of a staging row.
Map<String, dynamic> _activity(Map<String, dynamic> row) =>
    json.decode(row['activity'] as String) as Map<String, dynamic>;

void main() {
  // ═══════════════════════════════════════════════════════════════
  // Group A: Capture — per-field scope preserved
  // ═══════════════════════════════════════════════════════════════

  group('A: capture preserves per-field scope', () {
    test('A1: capture(encryptFields:{comment}) records encrypted_fields '
        '[comment]', () async {
      final svc = await _makeSync();
      final id = await svc.capture(
        title: 'Scoped Comment',
        comment: 'secret',
        encryptFields: {'comment'},
      );
      final row = await svc.stagingStore.getRow(id);
      final act = _activity(row!);
      expect(act['encrypted_fields'], ['comment']);
      // boolean preserved alongside the scope (backward compat)
      expect(act['has_encrypted_fields'], isTrue);
    });

    test('A2: capture(encryptFields:{comment}) scope is exactly {comment}', () async {
      final svc = await _makeSync();
      final id = await svc.capture(
        title: 'Title stays plain',
        tags: ['t'],
        comment: 'hidden',
        encryptFields: {'comment'},
      );
      final row = await svc.stagingStore.getRow(id);
      final act = _activity(row!);
      expect(act['encrypted_fields'], ['comment']);
      // title/tags are not in the scope
      expect(act['encrypted_fields'], isNot(contains('title')));
      expect(act['encrypted_fields'], isNot(contains('tags')));
    });

    test('A3: capture(encryptFields:{}) records no scope, flag false', () async {
      final svc = await _makeSync();
      final id = await svc.capture(title: 'Plain', encryptFields: {});
      final row = await svc.stagingStore.getRow(id);
      final act = _activity(row!);
      final scope = act['encrypted_fields'] as List?;
      expect(scope == null || scope.isEmpty, isTrue);
      expect(act['has_encrypted_fields'], isNot(isTrue));
      expect(row['has_encrypted_fields'], isNot(isTrue));
    });

    test('A4: capture(encryptFields:{title,tags,comment}) records all three',
        () async {
      final svc = await _makeSync();
      final id = await svc.capture(
        title: 'All',
        tags: ['x'],
        comment: 'c',
        encryptFields: {'title', 'tags', 'comment'},
      );
      final row = await svc.stagingStore.getRow(id);
      final act = _activity(row!);
      expect(act['encrypted_fields'], ['comment', 'tags', 'title']);
    });

    test('A5: has_encrypted_fields true iff scope non-empty', () async {
      final svc = await _makeSync();
      final scopedId = await svc.capture(
        title: 'Scoped',
        encryptFields: {'title'},
      );
      final scopedRow = await svc.stagingStore.getRow(scopedId);
      expect(scopedRow!['has_encrypted_fields'], isTrue);
      expect(_activity(scopedRow)['has_encrypted_fields'], isTrue);

      final plainId = await svc.capture(title: 'Plain', encryptFields: {});
      final plainRow = await svc.stagingStore.getRow(plainId);
      expect(plainRow!['has_encrypted_fields'], isNot(isTrue));
    });

    test('A6: structural fields never appear in encrypted_fields', () async {
      final svc = await _makeSync();
      final id = await svc.capture(
        title: 'Structural',
        encryptFields: {'title'},
        startEpoch: 1700000000000,
      );
      final row = await svc.stagingStore.getRow(id);
      final scope = (_activity(row!)['encrypted_fields'] as List).cast<String>();
      for (final structural in ['start_epoch', 'end_epoch', 'pauses', 'duration']) {
        expect(scope, isNot(contains(structural)));
      }
      expect(scope, ['title']);
    });

    test('A7: modify(encryptFields:{comment}) adds comment scope only', () async {
      final svc = await _makeSync();
      final id = await svc.capture(
        title: 'No Encrypt',
        comment: 'plain',
        encryptFields: {},
      );
      await svc.modify(id, {'comment': 'now secret'}, encryptFields: {'comment'});
      final row = await svc.stagingStore.getRow(id);
      final act = _activity(row!);
      expect(act['encrypted_fields'], ['comment']);
      expect(act['encrypted_fields'], isNot(contains('title')));
      expect(act['comment'], 'now secret');
    });

    test('A8: modify(encryptFields:{}) clears a previously-set scope', () async {
      final svc = await _makeSync();
      final id = await svc.capture(
        title: 'Was Secret',
        comment: 'secret',
        encryptFields: {'comment'},
      );
      await svc.modify(id, {'comment': 'now public'}, encryptFields: {});
      final row = await svc.stagingStore.getRow(id);
      final act = _activity(row!);
      final scope = act['encrypted_fields'] as List?;
      expect(scope == null || scope.isEmpty, isTrue);
      expect(act['has_encrypted_fields'], isNot(isTrue));
    });

    test('A9: capture(encryptFields:{title}) does not imply duration', () async {
      final svc = await _makeSync();
      final id = await svc.capture(
        title: 'Title Only',
        encryptFields: {'title'},
      );
      final row = await svc.stagingStore.getRow(id);
      final scope = (_activity(row!)['encrypted_fields'] as List).cast<String>();
      expect(scope, ['title']);
      expect(scope, isNot(contains('duration')));
    });
  });

  // ═══════════════════════════════════════════════════════════════
  // Group B: Staging storage — scope round-trips
  // ═══════════════════════════════════════════════════════════════

  group('B: staging scope round-trips', () {
    test('B1: scope {title,comment} survives write → read-back', () async {
      final svc = await _makeSync();
      final id = await svc.capture(
        title: 'Round Trip',
        comment: 'note',
        encryptFields: {'title', 'comment'},
      );
      final row = await svc.stagingStore.getRow(id);
      expect(_activity(row!)['encrypted_fields'], ['comment', 'title']);
    });

    test('B2: partial scope {title,comment} keeps tags plaintext', () async {
      final svc = await _makeSync();
      final id = await svc.capture(
        title: 'Partial',
        tags: ['visible'],
        comment: 'note',
        encryptFields: {'title', 'comment'},
      );
      final row = await svc.stagingStore.getRow(id);
      final scope = (_activity(row!)['encrypted_fields'] as List).cast<String>();
      expect(scope, ['comment', 'title']);
      expect(scope, isNot(contains('tags')));
    });

    test('B3: legacy row (flag true, no scope) is not silently de-scoped',
        () async {
      final svc = await _makeSync();
      final id = await svc.capture(
        title: 'Legacy',
        comment: 'note',
        encryptFields: {'title', 'comment'},
      );
      // Simulate a pre-fix staging row: strip the scope, keep the boolean.
      final row = await svc.stagingStore.getRow(id);
      final act = _activity(row!);
      act.remove('encrypted_fields');
      act['has_encrypted_fields'] = true;
      row['activity'] = json.encode(act);
      row['has_encrypted_fields'] = true;
      row.remove('encrypted_fields');
      await svc.stagingStore.putRow(row);

      final reread = await svc.stagingStore.getRow(id);
      final rereadAct = _activity(reread!);
      // D3: the engine defaults to {title,tags,comment}; staging must keep the
      // legacy boolean so that default still applies (no silent de-scope).
      expect(rereadAct['has_encrypted_fields'], isTrue);
      expect(rereadAct.containsKey('encrypted_fields'), isFalse);
    });

    test('B5: empty-scope staging commits with no opt-in _enc fields', () async {
      final svc = await _makeSync();
      final id = await svc.capture(
        title: 'Plain',
        tags: ['t'],
        comment: 'c',
        encryptFields: {},
      );
      final row = await svc.stagingStore.getRow(id);
      final act = _activity(row!);
      expect(act['has_encrypted_fields'], isNot(isTrue));
      final scope = act['encrypted_fields'] as List?;
      expect(scope == null || scope.isEmpty, isTrue);
    });

    test('B6: comment scope is recorded even though comment flows via blob',
        () async {
      final svc = await _makeSync();
      final id = await svc.capture(
        title: 'Comment Via Blob',
        comment: 'hidden note',
        encryptFields: {'comment'},
      );
      final row = await svc.stagingStore.getRow(id);
      final act = _activity(row!);
      expect(act['comment'], 'hidden note');
      expect(act['encrypted_fields'], ['comment']);
    });

    test('B7: canonical staging hash stays deterministic with a scope present',
        () async {
      // Risk flag (ADR-034): `encrypted_fields` must be added to the canonical
      // activity map at a pinned sorted-key position without breaking the
      // byte-identical staging hash. dtoToCanonicalRow must carry the scope.
      final dto = <String, dynamic>{
        'activity_id': 'a1',
        'entry_id': 'a1',
        'title': 'Hashed',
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
      final row = dtoToCanonicalRow(dto, deviceId: 'dev1', now: 0);
      final act = json.decode(row['activity']) as Map<String, dynamic>;
      // Scope must reach the canonical activity map (pinned key position).
      expect(act['encrypted_fields'], ['comment', 'title']);
      // Deterministic: two identical rows hash identically.
      final row2 = dtoToCanonicalRow(dto, deviceId: 'dev1', now: 0);
      expect(computeStagingHash([row]), computeStagingHash([row2]));
    });
  });

  // ═══════════════════════════════════════════════════════════════
  // Group F: Display [encrypted] (F1–F4)
  // ═══════════════════════════════════════════════════════════════

  group('F: display [encrypted]', () {
    Future<void> seedRow(SyncService svc, Map<String, dynamic> activity) async {
      await svc.stagingStore.putRow({
        'activity_id': 'a-${activity['title'] ?? 'seed'}',
        'activity_status': 'ended',
        'activity': json.encode(activity),
        'updated_at': 0,
      });
    }

    test('F1: encrypted title shows [Encrypted] when locked', () async {
      final svc = await _makeSync();
      final cipher = svc.crypto.encryptWithCachedKey('Secret Title');
      await seedRow(svc, {
        'title_enc': cipher,
        'has_encrypted_fields': true,
        'start_epoch': 1700000000000,
        'duration': 0,
      });
      final entries = await svc.getEntries();
      expect(entries.single['title'], '[Encrypted]');
      expect(entries.single['is_sensitive_encrypted'], isTrue);
    });

    test('F2: only encrypted fields hidden; plaintext siblings visible',
        () async {
      final svc = await _makeSync();
      final cipher = svc.crypto.encryptWithCachedKey('Hidden Title');
      await seedRow(svc, {
        'title_enc': cipher,
        'has_encrypted_fields': true,
        'start_epoch': 1700000000000,
        'duration': 0,
        'tags': ['visible', 'tag'],
        'comment': 'visible comment',
      });
      final entries = await svc.getEntries();
      final dto = entries.single;
      expect(dto['title'], '[Encrypted]');
      expect(dto['tags'], ['visible', 'tag']);
      expect(dto['comment'], 'visible comment');
    });

    test('F3: partial display — tags hidden, title visible', () async {
      final svc = await _makeSync();
      final cipher = svc.crypto.encryptWithCachedKey('["hidden"]');
      await seedRow(svc, {
        'title': 'Visible Title',
        'tags_enc': cipher,
        'has_encrypted_fields': true,
        'start_epoch': 1700000000000,
        'duration': 0,
      });
      final entries = await svc.getEntries();
      final dto = entries.single;
      expect(dto['title'], 'Visible Title');
      expect(dto['tags'], isEmpty);
      expect(dto['tags_enc'], cipher);
      expect(dto['is_sensitive_encrypted'], isTrue);
    });

    test('F4: reveal decrypts the selected field ciphertext', () async {
      final svc = await _makeSync();
      final cipher = svc.crypto.encryptWithCachedKey('Revealed Title');
      await seedRow(svc, {
        'title_enc': cipher,
        'has_encrypted_fields': true,
        'start_epoch': 1700000000000,
        'duration': 0,
      });
      final entries = await svc.getEntries();
      final dto = entries.single;
      // The DTO surfaces the ciphertext so the UI can reveal (decrypt) on demand.
      expect(dto['title_enc'], cipher);
      expect(svc.crypto.decryptWithCachedKey(dto['title_enc'] as String),
          'Revealed Title');
    });
  });
}
