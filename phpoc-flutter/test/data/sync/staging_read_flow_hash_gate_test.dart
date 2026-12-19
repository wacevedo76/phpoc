import 'dart:convert' show json, utf8;
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:phpoc_flutter/core/crypto/crypto_service.dart';
import 'package:phpoc_flutter/core/models/sync_result.dart';
import 'package:phpoc_flutter/data/storage/database.dart';
import 'package:phpoc_flutter/data/sync/staging_paths.dart';
import 'package:phpoc_flutter/data/sync/staging_store.dart';
import 'package:phpoc_flutter/data/sync/sync_service.dart';
import 'package:phpoc_flutter/data/sync/transport.dart';

/// Staging Read-Flow Hash Gate — ADR-034 P3 (Flutter side, Group G).
///
/// Phase 2 (RED). Locks in the read-flow hash-gate contract for Flutter:
///   G13  matching specifier + equal hashes → ready with NO blob I/O (skip)
///   G14  differing hashes → reconcile (blob pulled/pushed)
///   G15  remote lacks staging_hash (legacy) → reconcile (treat as changed)
///   G16  local lacks last_seen_hash (first run) → reconcile (treat as changed)
///   G17  specifier mismatch → reauthNeeded even when hashes match
///   G18  after a differing-hash reconcile, last_seen_hash is refreshed
///
/// RED expectations: G13 fails (the current _fastPathRowLevel ignores the
/// cookie staging_hash and reconciles/pushes on a hash-index mismatch — no
/// cookie-hash gate exists yet). G14–G17 are guards (reconcile/reauth already
/// happen via the hash-index path). G18 depends on reconcile refreshing the
/// baseline.
///
/// Run: flutter test test/data/sync/staging_read_flow_hash_gate_test.dart

const _mk = '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f';
const _hashA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const _hashB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

// ═══════════════════════════════════════════════════════════════════
// Test Infrastructure (self-contained; library-private symbols are not
// importable across files)
// ═══════════════════════════════════════════════════════════════════

class _FakeStorage {
  final Map<String, dynamic> _data = {};
  Future<dynamic> get(String key) async => _data[key];
  Future<void> set(String key, dynamic value) async => _data[key] = value;
  Future<void> remove(String key) async => _data.remove(key);
}

/// Configurable transport: a map of remote path → bytes for pull(), plus
/// recorded push/pull paths for assertions.
class _ConfigTransport extends HttpTransport {
  final Map<String, Uint8List> remote = {};
  final List<String> pushPaths = [];
  final List<String> pullPaths = [];

  _ConfigTransport()
      : super(baseUrl: 'https://test.example.com', apiKey: 'test-key');

  @override
  Future<Uint8List?> pull(String path) async {
    pullPaths.add(path);
    return remote[path];
  }

  @override
  Future<void> push(String path, Uint8List data) async {
    pushPaths.add(path);
  }

  @override
  Future<List<String>> listFiles(String prefix) async => [];

  @override
  Future<void> delete(String path) async {}
}

Future<CryptoService> _makeCrypto() async {
  final crypto = CryptoService();
  await crypto.initialize();
  crypto.setMasterKey(_mk);
  return crypto;
}

class _Harness {
  final SyncService svc;
  final StagingStore stagingStore;
  final _FakeStorage storage;
  final _ConfigTransport transport;
  final AppDatabase db;

  _Harness(this.svc, this.stagingStore, this.storage, this.transport, this.db);

  Future<void> addRow({
    required String activityId,
    String status = 'active',
    int updatedAt = 1000,
  }) async {
    final activity = <String, dynamic>{
      'title': 'Test Task',
      'start_epoch': 1000,
      'duration': 0,
      'is_active': status == 'active',
      'is_paused': status == 'paused',
      'pauses': <dynamic>[],
      'tags': <dynamic>[],
      'device_uuid': 'test-device',
    };
    await stagingStore.putRow({
      'activity_id': activityId,
      'activity_status': status,
      'activity': json.encode(activity),
      'updated_at': updatedAt,
      'committed': false,
      'title': 'Test Task',
      'start_epoch': 1000,
      'duration': 0,
    }, preserveUpdatedAt: true);
  }

  Future<void> seedLocalCookie(String specifier, {String? lastSeenHash}) async {
    await storage.set('cookie', {
      'device_specifier': specifier,
      'creation_time': DateTime.now().millisecondsSinceEpoch,
      if (lastSeenHash != null) 'last_seen_hash': lastSeenHash,
    });
  }

  void setRemoteCookie(String specifier, {String? stagingHash}) {
    transport.remote[StagingPaths.remoteDeviceCookie] = Uint8List.fromList(
      utf8.encode(
        json.encode({
          'device_uuid': 'remote-device-uuid',
          'device_specifier': specifier,
          'seq': 1,
          if (stagingHash != null) 'staging_hash': stagingHash,
        }),
      ),
    );
  }

  Future<Map<String, dynamic>?> localCookie() async =>
      (await storage.get('cookie')) as Map<String, dynamic>?;

  Future<void> close() async {
    svc.dispose();
    await db.close();
  }
}

Future<_Harness> _makeHarness() async {
  final crypto = await _makeCrypto();
  final transport = _ConfigTransport();
  final storage = _FakeStorage();
  final db = AppDatabase.inMemory();
  final stagingStore = StagingStore(db);
  final svc = SyncService(
    storage: storage,
    crypto: crypto,
    transport: transport,
    stagingStore: stagingStore,
  );
  return _Harness(svc, stagingStore, storage, transport, db);
}

// ═══════════════════════════════════════════════════════════════════
// Tests
// ═══════════════════════════════════════════════════════════════════

void main() {
  group('G-Flutter: Read-flow hash gate (ADR-034 P3)', () {
    test('G13: equal hashes → ready with NO blob push', () async {
      final h = await _makeHarness();
      await h.addRow(activityId: 'task-a');
      await h.seedLocalCookie('s1', lastSeenHash: _hashA);
      h.setRemoteCookie('s1', stagingHash: _hashA);

      final result = await h.svc.checkAndSync();

      expect(result, SyncCheckResult.ready, reason: 'G13 returns ready');
      expect(
        h.transport.pushPaths.contains(StagingPaths.remoteRowLevelBlob),
        isFalse,
        reason: 'G13 equal hashes must skip the blob push: '
            '${h.transport.pushPaths}',
      );
      await h.close();
    });

    test('G14: differing hashes → reconcile (blob pushed)', () async {
      final h = await _makeHarness();
      await h.addRow(activityId: 'task-a');
      await h.seedLocalCookie('s1', lastSeenHash: _hashA);
      h.setRemoteCookie('s1', stagingHash: _hashB);

      final result = await h.svc.checkAndSync();

      expect(result, SyncCheckResult.ready, reason: 'G14 returns ready');
      expect(
        h.transport.pushPaths.contains(StagingPaths.remoteRowLevelBlob),
        isTrue,
        reason: 'G14 differing hashes must reconcile (push the blob)',
      );
      await h.close();
    });

    test('G15: missing remote staging_hash → reconcile (treat as changed)',
        () async {
      final h = await _makeHarness();
      await h.addRow(activityId: 'task-a');
      await h.seedLocalCookie('s1', lastSeenHash: _hashA);
      h.setRemoteCookie('s1'); // no staging_hash

      final result = await h.svc.checkAndSync();

      expect(result, SyncCheckResult.ready, reason: 'G15 returns ready');
      expect(
        h.transport.pushPaths.contains(StagingPaths.remoteRowLevelBlob),
        isTrue,
        reason: 'G15 missing remote hash must reconcile (push the blob)',
      );
      await h.close();
    });

    test('G16: missing local last_seen_hash → reconcile (treat as changed)',
        () async {
      final h = await _makeHarness();
      await h.addRow(activityId: 'task-a');
      await h.seedLocalCookie('s1'); // no last_seen_hash
      h.setRemoteCookie('s1', stagingHash: _hashA);

      final result = await h.svc.checkAndSync();

      expect(result, SyncCheckResult.ready, reason: 'G16 returns ready');
      expect(
        h.transport.pushPaths.contains(StagingPaths.remoteRowLevelBlob),
        isTrue,
        reason: 'G16 missing local hash must reconcile (push the blob)',
      );
      await h.close();
    });

    test('G17: specifier mismatch → reauthNeeded even when hashes match',
        () async {
      final h = await _makeHarness();
      await h.addRow(activityId: 'task-a');
      await h.seedLocalCookie('s1', lastSeenHash: _hashA);
      h.setRemoteCookie('s2', stagingHash: _hashA);

      final result = await h.svc.checkAndSync();

      expect(result, SyncCheckResult.reauthNeeded,
          reason: 'G17 specifier mismatch must force reauth');
      await h.close();
    });

    test('G18: differing-hash reconcile refreshes last_seen_hash', () async {
      final h = await _makeHarness();
      await h.addRow(activityId: 'task-a');
      await h.seedLocalCookie('s1', lastSeenHash: _hashA);
      h.setRemoteCookie('s1', stagingHash: _hashB);

      await h.svc.checkAndSync();

      final local = await h.localCookie();
      expect(local, isNotNull, reason: 'G18 local cookie exists');
      expect(
        local!['last_seen_hash'],
        isNot(_hashA),
        reason: 'G18 last_seen_hash was not refreshed',
      );
      await h.close();
    });
  });
}
