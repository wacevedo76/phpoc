import 'dart:convert' show jsonDecode;

import 'package:flutter_test/flutter_test.dart';
import 'package:phpoc_flutter/core/crypto/crypto_service.dart';
import 'package:phpoc_flutter/data/ledger/engine.dart';
import 'package:phpoc_flutter/data/ledger/helpers.dart'
    show computeEntryHash, computeContentHash, verifyContentHash;

/// SR-02 Flutter per-field encryption — Phase 2 (RED) engine-side tests.
///
/// Blueprint: docs/planning/flutter/SR02_PER_FIELD_ENCRYPTION_PHASE1.md
///   Group C: Engine commit — `_prepareEntries` encrypts only selected fields (11)
///   Group D: Decrypt/read path — `_decryptPerField` + revert (regression, 6)
///   Group E: Cross-client parity (wire format, 7)
///   Group F (F5/F6): blind index + merge skip (regression, 2)
///
/// Expected: RED — `engine.dart` `_prepareEntries()` still collapses
/// `has_encrypted_fields` into an all-encrypt and does not read an
/// `encrypted_fields` scope, so every Group C/E assertion that requires
/// per-field granularity fails, and the legacy-duration (G4-style) behavior is
/// gone.
///
/// Design decisions locked in by these tests (Phase 1 D1–D6):
///   D1  encryptable (opt-in) set = {title, tags, comment, duration}
///   D2  scope recorded as `encrypted_fields` (sorted `List<String>`) alongside
///       the `has_encrypted_fields` boolean
///   D3  legacy default when `has_encrypted_fields == true` and no
///       `encrypted_fields` list = {title, tags, comment} (NO duration)
///   D4  `duration` is opt-in — encrypted only when 'duration' is in scope

// ── In-memory store fakes ───────────────────────────────────────

class _FakeLedgerStore {
  final List<Map<String, dynamic>> blocks = [];

  List<Map<String, dynamic>> readBlocks({int start = 0, int? end}) {
    final e = end ?? blocks.length;
    return blocks.sublist(start, e);
  }

  void appendBlocks(List<Map<String, dynamic>> b) => blocks.addAll(b);

  List<Map<String, dynamic>> truncate(int keepCount) {
    if (keepCount >= blocks.length) return [];
    final removed = blocks.sublist(keepCount);
    blocks.removeRange(keepCount, blocks.length);
    return removed;
  }

  int getBlockCount() => blocks.length;
  Map<String, dynamic>? getLastBlock() => blocks.isEmpty ? null : blocks.last;
}

class _FakeIndexStore {
  Map<String, dynamic>? _data;
  Map<String, dynamic>? readIndex() => _data;
  void writeIndex(Map<String, dynamic>? data) => _data = data;
}

class _FakeStagingStore {
  final List<Map<String, dynamic>> entries = [];
  List<Map<String, dynamic>> readEntries() => List.from(entries);
  void writeEntries(List<Map<String, dynamic>> e) {
    entries
      ..clear()
      ..addAll(e);
  }
}

// ── Test constants ──────────────────────────────────────────────

const mkHex = '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f';
const identitySecret = 'identity-secret-32-bytes-xxxxxx';

/// A fresh engine plus its mutable fake store (for corrupt-ciphertext tests).
(LedgerEngine, _FakeLedgerStore) _makeEngine() {
  final crypto = CryptoService();
  crypto.initialize();
  crypto.setMasterKey(mkHex);

  final store = _FakeLedgerStore();
  final indexStore = _FakeIndexStore();
  final stagingStore = _FakeStagingStore();

  final engine = LedgerEngine(
    crypto: crypto,
    store: store,
    indexStore: indexStore,
    stagingStore: stagingStore,
    identitySecret: identitySecret,
  );
  engine.chain.buildGenesisBlock(
    username: 'testuser',
    email: 'test@test.com',
    recoverySeedEnc: 'seed-enc',
    identityPubKey: 'pub-key',
    identitySecretEncFallback: 'fallback',
  );
  return (engine, store);
}

/// Build a commit-ready entry map. [encryptedFields] is the explicit per-field
/// scope; when null the scope key is omitted (legacy `has_encrypted_fields`
/// only, exercising D3).
Map<String, dynamic> _makeEntry({
  required String title,
  int startEpoch = 1700000000000,
  int duration = 0,
  int? endEpoch,
  bool hasEncryptedFields = false,
  List<String>? encryptedFields,
  String? comment,
  List<String>? tags,
}) {
  final entry = <String, dynamic>{
    'title': title,
    'start_epoch': startEpoch,
    'duration': duration,
    'end_epoch': endEpoch,
    'has_encrypted_fields': hasEncryptedFields,
    'comment': comment ?? '',
    'tags': tags ?? <String>[],
    'metadata': <String, dynamic>{},
    'pauses': <Map<String, dynamic>>[],
  };
  if (encryptedFields != null) {
    entry['encrypted_fields'] = List<String>.from(encryptedFields)..sort();
  }
  return entry;
}

/// The `data` map of the single entry in the last day block.
Map<String, dynamic> _committedData(LedgerEngine engine) {
  final blocks = engine.chain.readAll();
  final dayBlock = blocks.lastWhere((b) => b['type'] == 'day');
  return (dayBlock['entries'][0]['data'] as Map).cast<String, dynamic>();
}

void main() {
  // ═══════════════════════════════════════════════════════════════
  // Group C: Engine commit — `_prepareEntries` encrypts only selected fields
  // ═══════════════════════════════════════════════════════════════

  group('C: _prepareEntries encrypts only selected fields', () {
    test('C1: scope {title} encrypts only title', () {
      final (engine, _) = _makeEngine();
      engine.commit([
        _makeEntry(
          title: 'Title Only',
          duration: 5000,
          hasEncryptedFields: true,
          encryptedFields: ['title'],
          tags: ['a', 'b'],
          comment: 'secret comment',
        ),
      ]);

      final data = _committedData(engine);
      expect(data.containsKey('title_enc'), isTrue);
      expect(data.containsKey('title'), isFalse);
      // tags / comment / duration stay plaintext
      expect(data['tags'], ['a', 'b']);
      expect(data.containsKey('tags_enc'), isFalse);
      expect(data['comment'], 'secret comment');
      expect(data.containsKey('comment_enc'), isFalse);
      expect(data['duration'], 5000);
      expect(data.containsKey('duration_enc'), isFalse);
    });

    test('C2: scope {tags} encrypts tags as JSON array; title plaintext', () {
      final (engine, _) = _makeEngine();
      engine.commit([
        _makeEntry(
          title: 'Tags Only',
          hasEncryptedFields: true,
          encryptedFields: ['tags'],
          tags: ['zeta', 'alpha'],
        ),
      ]);

      final data = _committedData(engine);
      expect(data.containsKey('tags_enc'), isTrue);
      expect(data.containsKey('tags'), isFalse);
      final decrypted = engine.crypto.decryptWithCachedKey(
        data['tags_enc'] as String,
      );
      expect(jsonDecode(decrypted), ['alpha', 'zeta']); // SR-10: normalized+sorted
      // title stays plaintext
      expect(data['title'], 'Tags Only');
      expect(data.containsKey('title_enc'), isFalse);
    });

    test('C3: scope {comment} encrypts comment only when non-empty', () {
      final (engine, _) = _makeEngine();
      engine.commit([
        _makeEntry(
          title: 'Comment Only',
          hasEncryptedFields: true,
          encryptedFields: ['comment'],
          comment: 'a secret note',
        ),
      ]);

      final data = _committedData(engine);
      expect(data.containsKey('comment_enc'), isTrue);
      expect(data.containsKey('comment'), isFalse);
      expect(data['title'], 'Comment Only');
      expect(data.containsKey('title_enc'), isFalse);
      expect(data.containsKey('tags_enc'), isFalse);

      // Empty comment with comment in scope → no comment_enc
      final (engine2, _) = _makeEngine();
      engine2.commit([
        _makeEntry(
          title: 'Empty Comment',
          hasEncryptedFields: true,
          encryptedFields: ['comment'],
          comment: '',
        ),
      ]);
      final data2 = _committedData(engine2);
      expect(data2.containsKey('comment_enc'), isFalse);
    });

    test('C4: scope {duration} encrypts duration only when non-zero', () {
      final (engine, _) = _makeEngine();
      engine.commit([
        _makeEntry(
          title: 'Timed',
          duration: 5000,
          hasEncryptedFields: true,
          encryptedFields: ['duration'],
        ),
      ]);

      final data = _committedData(engine);
      expect(data.containsKey('duration_enc'), isTrue);
      expect(data.containsKey('duration'), isFalse);
      final decrypted = engine.crypto.decryptWithCachedKey(
        data['duration_enc'] as String,
      );
      expect(decrypted, '5000');
      // title/tags/comment stay plaintext
      expect(data['title'], 'Timed');
      expect(data.containsKey('title_enc'), isFalse);

      // Zero duration with duration in scope → no duration_enc
      final (engine2, _) = _makeEngine();
      engine2.commit([
        _makeEntry(
          title: 'Zero Timed',
          duration: 0,
          hasEncryptedFields: true,
          encryptedFields: ['duration'],
        ),
      ]);
      final data2 = _committedData(engine2);
      expect(data2.containsKey('duration_enc'), isFalse);
    });

    test('C5: scope {title,tags,comment} encrypts all three (legacy behavior)',
        () {
      final (engine, _) = _makeEngine();
      engine.commit([
        _makeEntry(
          title: 'All Three',
          hasEncryptedFields: true,
          encryptedFields: ['title', 'tags', 'comment'],
          tags: ['work'],
          comment: 'note',
        ),
      ]);

      final data = _committedData(engine);
      expect(data.containsKey('title_enc'), isTrue);
      expect(data.containsKey('tags_enc'), isTrue);
      expect(data.containsKey('comment_enc'), isTrue);
      expect(data.containsKey('title'), isFalse);
      expect(data.containsKey('tags'), isFalse);
      expect(data.containsKey('comment'), isFalse);
    });

    test('C6: empty scope → no opt-in _enc fields (plaintext commit)', () {
      final (engine, _) = _makeEngine();
      engine.commit([
        _makeEntry(
          title: 'Plain',
          hasEncryptedFields: false,
          encryptedFields: <String>[],
          comment: 'visible',
          tags: ['a'],
        ),
      ]);

      final data = _committedData(engine);
      expect(data.containsKey('title_enc'), isFalse);
      expect(data.containsKey('tags_enc'), isFalse);
      expect(data.containsKey('comment_enc'), isFalse);
      expect(data.containsKey('duration_enc'), isFalse);
      expect(data['title'], 'Plain');
    });

    test('C7: has_encrypted_fields written true iff scope non-empty', () {
      final (engine, _) = _makeEngine();
      engine.commit([
        _makeEntry(
          title: 'Scoped',
          hasEncryptedFields: true,
          encryptedFields: ['title'],
        ),
        _makeEntry(
          title: 'Unscoped',
          hasEncryptedFields: false,
          encryptedFields: <String>[],
        ),
      ]);

      final blocks = engine.chain.readAll();
      final dayBlock = blocks.lastWhere((b) => b['type'] == 'day');
      final entries = (dayBlock['entries'] as List)
          .map((e) => (e['data'] as Map).cast<String, dynamic>())
          .toList();
      final scoped = entries.firstWhere((d) => d['title'] == 'Scoped' ||
          (d['title_enc'] != null));
      final unscoped = entries.firstWhere((d) => d['title'] == 'Unscoped');
      expect(scoped['has_encrypted_fields'], isTrue);
      expect(unscoped['has_encrypted_fields'], isFalse);
    });

    test('C8: structural fields still encrypted regardless of scope', () {
      final (engine, _) = _makeEngine();
      engine.commit([
        _makeEntry(title: 'Structural', duration: 1000),
      ]);

      final data = _committedData(engine);
      expect(data.containsKey('startTime_enc'), isTrue);
      expect(data.containsKey('endTime_enc'), isTrue);
      expect(data.containsKey('metadata_enc'), isTrue);
      expect(data.containsKey('pauses_enc'), isTrue);
    });

    test('C9: content_hash is plaintext-bound (invariant under re-encryption)',
        () {
      final (engine, _) = _makeEngine();
      engine.commit([
        _makeEntry(
          title: 'Hash Invariant',
          hasEncryptedFields: true,
          encryptedFields: ['title'],
        ),
      ]);

      final data = _committedData(engine);
      final originalHash = data['content_hash'] as String;

      // Re-encrypt the same title with a fresh nonce → different ciphertext,
      // same plaintext. content_hash must be unchanged (plaintext-bound).
      final title = engine.crypto.decryptWithCachedKey(
        data['title_enc'] as String,
      );
      expect(title, 'Hash Invariant');
      data['title_enc'] = engine.crypto.encryptWithCachedKey(title);
      expect(data['title_enc'], isNot(originalHash)); // sanity: new ciphertext
      final recomputed = computeContentHash(data, engine.crypto);
      expect(recomputed, originalHash,
          reason: 'content_hash is computed over decrypted plaintext and must '
              'not change when the ciphertext bytes change');
    });

    test('C10: entry hash is ciphertext-bound and per-field block verifies', () {
      final (engine, _) = _makeEngine();
      engine.commit([
        _makeEntry(
          title: 'Verify Me',
          duration: 5000,
          hasEncryptedFields: true,
          encryptedFields: ['title', 'comment'],
          comment: 'note',
        ),
      ]);

      final blocks = engine.chain.readAll();
      final dayBlock = blocks.lastWhere((b) => b['type'] == 'day');
      final entryWrapper = dayBlock['entries'][0] as Map;
      final data = (entryWrapper['data'] as Map).cast<String, dynamic>();

      // entry hash = sha256(sort+indent2 JSON) over committed data (ciphertext)
      expect(computeEntryHash(data), entryWrapper['hash']);

      // content_hash verifies over the same committed data
      expect(
        verifyContentHash(
          data,
          data['content_hash'] as String,
          decryptFn: (c) => engine.crypto.decryptWithCachedKey(c),
        ),
        isTrue,
      );

      // the whole chain still verifies
      expect(engine.verify(), isTrue);
    });

    test('C11: empty title with title in scope still encrypts (F15 contract)',
        () {
      final (engine, _) = _makeEngine();
      engine.commit([
        _makeEntry(
          title: '',
          hasEncryptedFields: true,
          encryptedFields: ['title'],
        ),
      ]);

      final data = _committedData(engine);
      expect(data.containsKey('title_enc'), isTrue);
      expect(data.containsKey('title'), isFalse);
    });
  });

  // ═══════════════════════════════════════════════════════════════
  // Group D: Decrypt/read path — `_decryptPerField` + revert (regression)
  // ═══════════════════════════════════════════════════════════════

  group('D: decrypt/read path (via revert)', () {
    Map<String, dynamic> revertedData(LedgerEngine engine) {
      engine.revert(1);
      final staging = engine.stagingStore.readEntries();
      expect(staging, isNotEmpty);
      return (staging.first['data'] as Map).cast<String, dynamic>();
    }

    test('D1: title_enc → title', () {
      final (engine, _) = _makeEngine();
      engine.commit([
        _makeEntry(
          title: 'Secret Title',
          hasEncryptedFields: true,
          encryptedFields: ['title'],
        ),
      ]);
      final data = revertedData(engine);
      expect(data['title'], 'Secret Title');
      expect(data.containsKey('title_enc'), isFalse);
    });

    test('D2: tags_enc → JSON array', () {
      final (engine, _) = _makeEngine();
      engine.commit([
        _makeEntry(
          title: 'Tagged',
          hasEncryptedFields: true,
          encryptedFields: ['tags'],
          tags: ['b', 'a'],
        ),
      ]);
      final data = revertedData(engine);
      expect(data['tags'], ['a', 'b']); // SR-10: normalized+sorted
      expect(data.containsKey('tags_enc'), isFalse);
    });

    test('D3: comment_enc → comment', () {
      final (engine, _) = _makeEngine();
      engine.commit([
        _makeEntry(
          title: 'Commented',
          hasEncryptedFields: true,
          encryptedFields: ['comment'],
          comment: 'note',
        ),
      ]);
      final data = revertedData(engine);
      expect(data['comment'], 'note');
      expect(data.containsKey('comment_enc'), isFalse);
    });

    test('D4: duration_enc → int', () {
      final (engine, _) = _makeEngine();
      engine.commit([
        _makeEntry(
          title: 'Timed',
          duration: 5000,
          hasEncryptedFields: true,
          encryptedFields: ['duration'],
        ),
      ]);
      final data = revertedData(engine);
      expect(data['duration'], 5000);
      expect(data['duration'], isA<int>());
      expect(data.containsKey('duration_enc'), isFalse);
    });

    test('D5: plaintext fallback when _enc variant absent (dual read)', () {
      final (engine, _) = _makeEngine();
      // Only title encrypted — tags/comment remain plaintext and must
      // survive the revert round-trip unchanged.
      engine.commit([
        _makeEntry(
          title: 'Partial',
          hasEncryptedFields: true,
          encryptedFields: ['title'],
          tags: ['visible'],
          comment: 'plaintext comment',
        ),
      ]);
      final data = revertedData(engine);
      expect(data['title'], 'Partial');
      expect(data['tags'], ['visible']);
      expect(data['comment'], 'plaintext comment');
    });

    test('D6: corrupt ciphertext degrades gracefully (no crash)', () {
      final (engine, store) = _makeEngine();
      engine.commit([
        _makeEntry(
          title: 'Corrupt Me',
          hasEncryptedFields: true,
          encryptedFields: ['title'],
        ),
      ]);

      // Corrupt title_enc in the committed block before reverting.
      final dayBlock = store.blocks.lastWhere((b) => b['type'] == 'day');
      final entryWrapper = dayBlock['entries'][0] as Map;
      final data = (entryWrapper['data'] as Map).cast<String, dynamic>();
      data['title_enc'] = 'not-a-valid-ciphertext';

      final restored = engine.revert(1);
      expect(restored, 1);
      final staging = engine.stagingStore.readEntries();
      final reverted = (staging.first['data'] as Map).cast<String, dynamic>();
      // Degrades gracefully: no crash, title absent (fallback retained).
      expect(reverted.containsKey('title'), isFalse);
      expect(reverted.containsKey('title_enc'), isFalse);
    });
  });

  // ═══════════════════════════════════════════════════════════════
  // Group E: Cross-client parity (wire format)
  // ═══════════════════════════════════════════════════════════════

  group('E: cross-client wire format', () {
    test('E1: title_enc is a non-empty ciphertext that decrypts to title', () {
      final (engine, _) = _makeEngine();
      engine.commit([
        _makeEntry(
          title: 'Wire Title',
          hasEncryptedFields: true,
          encryptedFields: ['title'],
        ),
      ]);
      final data = _committedData(engine);
      expect(data['title_enc'], isA<String>());
      expect((data['title_enc'] as String).isNotEmpty, isTrue);
      expect(
        engine.crypto.decryptWithCachedKey(data['title_enc'] as String),
        'Wire Title',
      );
    });

    test('E2: tags_enc encrypts the JSON array of tags', () {
      final (engine, _) = _makeEngine();
      engine.commit([
        _makeEntry(
          title: 'Wire Tags',
          hasEncryptedFields: true,
          encryptedFields: ['tags'],
          tags: ['x', 'y'],
        ),
      ]);
      final data = _committedData(engine);
      final plain = engine.crypto.decryptWithCachedKey(
        data['tags_enc'] as String,
      );
      expect(jsonDecode(plain), ['x', 'y']);
    });

    test('E3: duration_enc encrypts the stringified int', () {
      final (engine, _) = _makeEngine();
      engine.commit([
        _makeEntry(
          title: 'Wire Duration',
          duration: 9876,
          hasEncryptedFields: true,
          encryptedFields: ['duration'],
        ),
      ]);
      final data = _committedData(engine);
      final plain = engine.crypto.decryptWithCachedKey(
        data['duration_enc'] as String,
      );
      expect(plain, '9876');
    });

    test('E4: content_hash is computed with _enc suffix KEPT', () {
      final (engine, _) = _makeEngine();
      engine.commit([
        _makeEntry(
          title: 'Hash Wire',
          hasEncryptedFields: true,
          encryptedFields: ['title'],
        ),
      ]);
      final data = _committedData(engine);
      // Recompute via the canonical KEEP-suffix path and confirm it matches.
      final recomputed = computeContentHash(data, engine.crypto);
      expect(recomputed, data['content_hash']);
      // The KEEP-suffix canonical map retains `title_enc` (decrypted to the
      // plaintext string) rather than renaming it to `title`.
      expect(data.containsKey('title'), isFalse);
      expect(data.containsKey('title_enc'), isTrue);
    });

    test('E5: per-field-encrypted block passes local chain verification', () {
      final (engine, _) = _makeEngine();
      engine.commit([
        _makeEntry(
          title: 'Verify Block',
          hasEncryptedFields: true,
          encryptedFields: ['title', 'comment'],
          comment: 'note',
        ),
      ]);
      expect(engine.verify(), isTrue);
    });

    test('E6: legacy has_encrypted_fields (no scope) defaults to '
        '{title,tags,comment} and still verifies', () {
      final (engine, _) = _makeEngine();
      engine.commit([
        _makeEntry(
          title: 'Legacy',
          hasEncryptedFields: true,
          // no encrypted_fields → D3 default {title, tags, comment}
          tags: ['legacy'],
          comment: 'note',
        ),
      ]);
      final data = _committedData(engine);
      // title/tags/comment all encrypted (legacy all-encrypt)
      expect(data.containsKey('title_enc'), isTrue);
      expect(data.containsKey('tags_enc'), isTrue);
      expect(data.containsKey('comment_enc'), isTrue);
      // duration NOT in the legacy default scope (D3/D4)
      expect(data.containsKey('duration_enc'), isFalse);
      expect(engine.verify(), isTrue);
    });

    test('E7: has_encrypted_fields remains present in committed data', () {
      final (engine, _) = _makeEngine();
      engine.commit([
        _makeEntry(
          title: 'Flag Present',
          hasEncryptedFields: true,
          encryptedFields: ['title'],
        ),
      ]);
      final data = _committedData(engine);
      expect(data['has_encrypted_fields'], isTrue);
    });
  });

  // ═══════════════════════════════════════════════════════════════
  // Group F (F5/F6): blind index + merge skip (regression)
  // ═══════════════════════════════════════════════════════════════

  group('F: blind index + merge skip (regression)', () {
    test('F5: blind index skips entries with title_enc and no plaintext title',
        () {
      final (engine, _) = _makeEngine();
      engine.commit([
        _makeEntry(
          title: 'Hidden',
          duration: 5000,
          hasEncryptedFields: true,
          encryptedFields: ['title'],
        ),
      ]);
      final results = engine.queryIndex('2023-11-14', '2023-11-15');
      expect(results.containsKey('Hidden'), isFalse);
    });

    test('F6: partial-scope entry with plaintext title still indexes', () {
      final (engine, _) = _makeEngine();
      // tags encrypted but title plaintext → title must still be indexed.
      engine.commit([
        _makeEntry(
          title: 'Indexable',
          duration: 5000,
          hasEncryptedFields: true,
          encryptedFields: ['tags'],
          tags: ['x'],
        ),
      ]);
      final results = engine.queryIndex('2023-11-14', '2023-11-15');
      expect(results['Indexable'], 5000);
    });
  });
}
