import 'dart:convert' show json, jsonDecode;

import 'package:flutter_test/flutter_test.dart';
import 'package:phpoc_flutter/core/crypto/crypto_service.dart';
import 'package:phpoc_flutter/data/ledger/engine.dart';
import 'package:phpoc_flutter/data/ledger/helpers.dart'
    show normalizeTags;
import 'package:phpoc_flutter/data/storage/database.dart';
import 'package:phpoc_flutter/data/sync/staging_store.dart';
import 'package:phpoc_flutter/data/sync/sync_service.dart';

/// SR-10 — Flutter tag normalization (Phase 2, RED).
///
/// Blueprint: docs/planning/flutter/SR10_SR11_PARITY_PHASE1.md
///   Group A: normalizeTags pure helper (A1–A8)
///   Group B: capture() normalizes tags (B1–B4)
///   Group C: modify() normalizes tags (C1–C2)
///   Group D: commit encrypts normalized tags (D1–D2)
///   Group E: cross-client golden vector (E1–E2)
///
/// Expected: RED — `normalizeTags` does not exist yet in
/// `lib/data/ledger/helpers.dart` (compile-time failure), and the
/// capture/modify/commit paths store tags verbatim (assertion failures once
/// the helper lands). Phase 3 adds `normalizeTags` + wires it into
/// `_buildActivityData`/`capture`/`modify`/`_prepareEntries`.

const _mkHex = '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f';
const _identitySecret = 'identity-secret-32-bytes-xxxxxx';

// ── SyncService harness (capture/modify) ────────────────────────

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

// ── LedgerEngine harness (commit) ───────────────────────────────

class _FakeLedgerStore {
  final List<Map<String, dynamic>> _blocks = [];
  List<Map<String, dynamic>> readBlocks({int start = 0, int? end}) {
    final e = end ?? _blocks.length;
    return _blocks.sublist(start, e);
  }

  void appendBlocks(List<Map<String, dynamic>> blocks) => _blocks.addAll(blocks);
  List<Map<String, dynamic>> truncate(int keepCount) {
    if (keepCount >= _blocks.length) return [];
    final removed = _blocks.sublist(keepCount);
    _blocks.removeRange(keepCount, _blocks.length);
    return removed;
  }

  int getBlockCount() => _blocks.length;
  Map<String, dynamic>? getLastBlock() =>
      _blocks.isEmpty ? null : _blocks.last;
}

class _FakeIndexStore {
  Map<String, dynamic>? _data;
  Map<String, dynamic>? readIndex() => _data;
  void writeIndex(Map<String, dynamic>? data) => _data = data;
}

class _FakeStagingStore {
  final List<Map<String, dynamic>> _entries = [];
  List<Map<String, dynamic>> readEntries() => List.from(_entries);
  void writeEntries(List<Map<String, dynamic>> entries) {
    _entries.clear();
    _entries.addAll(entries);
  }
}

LedgerEngine _makeEngine() {
  final crypto = CryptoService();
  crypto.initialize();
  crypto.setMasterKey(_mkHex);
  return LedgerEngine(
    crypto: crypto,
    store: _FakeLedgerStore(),
    indexStore: _FakeIndexStore(),
    stagingStore: _FakeStagingStore(),
    identitySecret: _identitySecret,
  );
}

void _initEngine(LedgerEngine engine) {
  engine.chain.buildGenesisBlock(
    username: 'testuser',
    email: 'test@test.com',
    recoverySeedEnc: 'seed-enc',
    identityPubKey: 'pub-key',
    identitySecretEncFallback: 'fallback',
  );
}

Map<String, dynamic> _entry({
  required String title,
  int startEpoch = 1700000000000,
  int duration = 3600000,
  required List<String> tags,
}) {
  return {
    'title': title,
    'start_epoch': startEpoch,
    'duration': duration,
    'end_epoch': startEpoch + duration,
    'has_encrypted_fields': true,
    'encrypted_fields': ['tags'],
    'tags': tags,
    'comment': '',
    'metadata': <String, dynamic>{},
    'pauses': <Map<String, dynamic>>[],
  };
}

/// Decrypt `tags_enc` from a committed entry back to the tags list.
List<String> _decryptTags(CryptoService crypto, Map<String, dynamic> data) {
  final plain = crypto.decryptWithCachedKey(data['tags_enc'] as String);
  return (jsonDecode(plain) as List).cast<String>();
}

void main() {
  group('A: normalizeTags pure helper', () {
    test('A1: null and empty → []', () {
      expect(normalizeTags(null), []);
      expect(normalizeTags(<String>[]), []);
    });

    test('A2: lowercases', () {
      expect(normalizeTags(['Work', 'WORK', 'work']), ['work']);
    });

    test('A3: strips whitespace', () {
      expect(normalizeTags(['  Gym  ', 'Gym']), ['gym']);
    });

    test('A4: dedupes case-insensitively', () {
      expect(normalizeTags(['work', 'Work', 'work']), ['work']);
    });

    test('A5: removes empty/whitespace-only', () {
      expect(normalizeTags(['', '  ', 'work']), ['work']);
    });

    test('A6: sorts ascending', () {
      expect(normalizeTags(['z', 'a', 'm']), ['a', 'm', 'z']);
    });

    test('A7: full pipeline (lowercase+strip+dedup+sort)', () {
      expect(normalizeTags(['  B ', 'a', 'A', 'b', '']), ['a', 'b']);
    });

    test('A8: golden vector matches Python _normalize_tags', () {
      expect(
        normalizeTags(['Running', ' reading ', 'Running', 'Gym', '  ']),
        ['gym', 'reading', 'running'],
      );
    });
  });

  group('B: capture normalizes tags', () {
    test('B1: row top-level tags are normalized', () async {
      final svc = await _makeSync();
      final id = await svc.capture(
          title: 'T', tags: ['Work', 'work', '  gym  ']);
      final row = await svc.stagingStore.getRow(id);
      expect(row!['tags'], ['gym', 'work']);
    });

    test('B2: activity blob tags are normalized', () async {
      final svc = await _makeSync();
      final id = await svc.capture(
          title: 'T', tags: ['Work', 'work', '  gym  ']);
      final row = await svc.stagingStore.getRow(id);
      expect(_activity(row!)['tags'], ['gym', 'work']);
    });

    test('B3: null tags → []', () async {
      final svc = await _makeSync();
      final id = await svc.capture(title: 'T', tags: null);
      final row = await svc.stagingStore.getRow(id);
      expect(row!['tags'], []);
      expect(_activity(row)['tags'], []);
    });

    test('B4: empty/whitespace-only tags → []', () async {
      final svc = await _makeSync();
      final id = await svc.capture(title: 'T', tags: ['', '  ']);
      final row = await svc.stagingStore.getRow(id);
      expect(row!['tags'], []);
      expect(_activity(row)['tags'], []);
    });
  });

  group('C: modify normalizes tags', () {
    test('C1: modify(tags:) normalizes', () async {
      final svc = await _makeSync();
      final id = await svc.capture(title: 'T', tags: ['x']);
      await svc.modify(id, {'tags': ['B', 'a', 'B']});
      final row = await svc.stagingStore.getRow(id);
      expect(row!['tags'], ['a', 'b']);
      expect(_activity(row)['tags'], ['a', 'b']);
    });

    test('C2: modify(non-tags) leaves normalized tags untouched', () async {
      final svc = await _makeSync();
      final id = await svc.capture(title: 'T', tags: ['B', 'a']);
      await svc.modify(id, {'comment': 'note'});
      final row = await svc.stagingStore.getRow(id);
      expect(row!['tags'], ['a', 'b']);
    });
  });

  group('D: commit encrypts normalized tags', () {
    test('D1: commit encrypts captured-normalized tags as sorted JSON', () {
      final engine = _makeEngine();
      _initEngine(engine);
      engine.commit([
        _entry(title: 'Tagged', duration: 1000, tags: ['work', 'urgent']),
      ]);
      final blocks = engine.chain.readAll();
      final data = blocks.last['entries'][0]['data'];
      expect(_decryptTags(engine.crypto, data), ['urgent', 'work']);
    });

    test('D2: commit normalizes verbatim/legacy tags before encrypting', () {
      final engine = _makeEngine();
      _initEngine(engine);
      engine.commit([
        _entry(
            title: 'Legacy',
            duration: 1000,
            tags: ['Zebra', 'apple', '  Apple  ', 'zebra']),
      ]);
      final blocks = engine.chain.readAll();
      final data = blocks.last['entries'][0]['data'];
      expect(_decryptTags(engine.crypto, data), ['apple', 'zebra']);
    });
  });

  group('E: cross-client tag parity', () {
    test('E1: golden vector matches Python _normalize_tags byte-for-byte', () {
      const cases = <List<String>, List<String>>{
        ['B', 'a', 'B']: ['a', 'b'],
        ['  Zzz  ', 'aaa', 'AAA', '']: ['aaa', 'zzz'],
        ['Run', ' run ', 'Gym', 'run']: ['gym', 'run'],
      };
      cases.forEach((input, expected) {
        expect(normalizeTags(input), expected);
      });
    });

    test('E2: decrypted tags_enc round-trips to the normalized array', () {
      final engine = _makeEngine();
      _initEngine(engine);
      engine.commit([
        _entry(title: 'RT', duration: 1000, tags: ['b', 'a', 'b']),
      ]);
      final blocks = engine.chain.readAll();
      final data = blocks.last['entries'][0]['data'];
      // Ciphertext is over the normalized array, so decrypt → ['a', 'b'].
      expect(_decryptTags(engine.crypto, data), ['a', 'b']);
    });
  });
}
