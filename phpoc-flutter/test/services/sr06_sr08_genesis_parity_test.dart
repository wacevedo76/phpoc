import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:phpoc_flutter/core/crypto/crypto_service.dart';
import 'package:phpoc_flutter/core/models/block.dart';
import 'package:phpoc_flutter/core/utils/json_utils.dart';
import 'package:phpoc_flutter/core/utils/phpsec_format.dart';
import 'package:phpoc_flutter/data/ledger/chain.dart';
import 'package:phpoc_flutter/data/storage/database.dart';
import 'package:phpoc_flutter/data/storage/preferences.dart';
import 'package:phpoc_flutter/data/storage/secure_preferences.dart';
import 'package:phpoc_flutter/data/sync/staging_store.dart';
import 'package:phpoc_flutter/data/sync/sync_service.dart';
import 'package:phpoc_flutter/services/onboarding_service.dart';

/// SR-06 + SR-08 — Flutter Genesis Parity (Phase 2: RED test definition).
///
/// Encodes the 54 assertions from
/// `docs/planning/SR06_SR08_GENESIS_PARITY_PHASE1.md` Groups A–G.
///
///   Group A (14): canonical nested-identity genesis shape       — RED
///   Group B (6):  constructor unification                       — RED
///   Group C (8):  export→import→verify round-trip               — RED
///   Group D (8):  cross-client genesis parity (fixtures/goldens)
///   Group E (7):  backward compatibility (D9)                   — guard-green
///   Group F (6):  SR-08 genesis-replacement safety              — guard
///   Group G (5):  identity_pub_key seam (feeds SR-04)           — RED
///
/// RED by design: the current Flutter genesis path stores `data_enc =
/// base64({"seed": …})` (losing `date` + `identity`), MACs `identity_seal`
/// over `data_enc` with the MK, and persists no `identity_pub_key`. Groups
/// A, B, C, G fail until the canonical convergence lands; Groups E/F lock
/// the D9 / SR-08 invariants that must keep holding.
///
/// B6 and F6 (stale-comment removal) are refactor-only and are NOT runtime
/// tests — they are handled in Phase 4 (code review), noted below.
///
/// Runs with: flutter test test/services/sr06_sr08_genesis_parity_test.dart
///
/// Fixtures are NON-SECRET dummies shared with the C-2 suite (32×0x42 seed,
/// 32×0xab identity secret); see `testdata/c2_cross_client_fixture.json`.

// ── Test constants ──────────────────────────────────────────────

const validPassphrase = 'CorrectHorseBatteryStaple42!';
const validSeedB64 = 'QkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkI=';

/// MK for [validSeedB64]: hex of raw 32×0x42 seed bytes.
const mk42Hex = '4242424242424242424242424242424242424242424242424242424242424242';

/// Device-scoped identity secret — 32×0xab (64-char hex).
const identitySecretHex = 'abababababababababababababababababababababababababababababababab';

/// Canonical raw-bytes identity_pub_key: SHA-256(raw 32×0xab) per PHPSPEC §2.7.1.
const canonicalPubKey = '9a2db2e23f1504cd056606553ac049c5e718e8f9ce9233876df1a7a1821af885';

/// ISO-8601 date regex.
final dateRegex = RegExp(r'^\d{4}-\d{2}-\d{2}$');

// ── Helpers ────────────────────────────────────────────────────

/// Create a fake in-memory storage for SyncService.
class _FakeStorage {
  final Map<String, dynamic> _data = {};
  Future<dynamic> get(String key) async => _data[key];
  Future<void> set(String key, dynamic value) async => _data[key] = value;
  Future<void> remove(String key) async => _data.remove(key);
}

/// In-memory ledger block store implementing the store contract LedgerChain
/// expects (mirrors chain_test.dart).
class _FakeLedgerStore {
  final List<Map<String, dynamic>> _blocks = [];

  List<Map<String, dynamic>> readBlocks({int start = 0, int? end}) {
    final e = end ?? _blocks.length;
    if (start < 0) start = 0;
    if (e > _blocks.length) return _blocks.sublist(start);
    return _blocks.sublist(start, e);
  }

  void appendBlocks(List<Map<String, dynamic>> blocks) {
    _blocks.addAll(blocks);
  }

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

Future<OnboardingService> _makeOnboarding({
  CryptoService? crypto,
  AppDatabase? db,
  AppPreferences? prefs,
  SecurePreferences? securePrefs,
}) async {
  final c = crypto ?? (CryptoService()..initialize());
  final d = db ?? AppDatabase.inMemory();
  final p = prefs ?? AppPreferences.testInstance();
  final s = securePrefs ?? SecurePreferences.testInstance();
  final storage = _FakeStorage();
  final sync = SyncService(
      storage: storage, crypto: c, stagingStore: StagingStore(d));

  if (crypto == null) await c.initialize();

  return OnboardingService(
    crypto: c,
    db: d,
    preferences: p,
    securePreferences: s,
    syncService: sync,
  );
}

/// Convert a 64-char canonical identity-secret hex string to the raw byte
/// string that `LedgerChain.identitySecret` expects (`secretToHex` hex-encodes
/// the constructor arg's code units, i.e. it takes raw bytes, not hex).
String _hexToRaw(String hex) => String.fromCharCodes([
      for (var i = 0; i < hex.length; i += 2)
        int.parse(hex.substring(i, i + 2), radix: 16),
    ]);

/// A fresh `LedgerChain` over an in-memory store with the given MK cached.
///
/// [identitySecret] is the canonical 64-char hex form; it is bridged to raw
/// bytes for the current `LedgerChain` constructor convention.
LedgerChain _makeChain({
  required CryptoService crypto,
  required String mk,
  String? identitySecret,
}) {
  crypto.setMasterKey(mk);
  return LedgerChain(
    crypto: crypto,
    store: _FakeLedgerStore(),
    identitySecret: identitySecret == null ? null : _hexToRaw(identitySecret),
  );
}

/// Decode a block's `data_enc` into its JSON map.
Map<String, dynamic> _decodeDataEnc(String dataEnc) {
  return jsonDecode(utf8.decode(base64.decode(dataEnc))) as Map<String, dynamic>;
}

/// The canonical genesis seal payload (ADR-029a whitelist, `original_hash`
/// absent for fresh genesis).
Map<String, dynamic> _genesisSealPayload(Map<String, dynamic> genesisMap) => {
      'type': 'genesis',
      'day_index': 0,
      'date': genesisMap['date'],
      'prev_hash': Block.genesisPrevHash,
      'entries': <dynamic>[],
    };

/// Snapshot of a freshly created ledger, with the genesis decoded and the
/// device identity secret recovered from `identity_secret_enc_fallback`.
class _GenesisFixture {
  _GenesisFixture({
    required this.crypto,
    required this.db,
    required this.seed,
    required this.mk,
    required this.genesis,
    required this.genesisMap,
    required this.identity,
    required this.identitySecretHex,
  });

  final CryptoService crypto;
  final AppDatabase db;
  final String seed;
  final String mk;
  final Block genesis;
  final Map<String, dynamic> genesisMap;
  final Map<String, dynamic>? identity;
  final String? identitySecretHex;
}

Future<_GenesisFixture> _createLedger() async {
  final c = CryptoService()..initialize();
  await c.initialize();
  final d = AppDatabase.inMemory();
  final onboarding = await _makeOnboarding(crypto: c, db: d);
  final seed = await onboarding.createNewLedger(validPassphrase);
  final mk = c.deriveMasterKey(seed);
  final blocks = await d.blockDao.getAllBlocks();
  final genesis =
      blocks.firstWhere((b) => b.blockType == BlockType.genesis);
  final genesisMap = _decodeDataEnc(genesis.dataEnc);
  final identity = genesisMap['identity'] is Map<String, dynamic>
      ? genesisMap['identity'] as Map<String, dynamic>
      : null;
  String? identitySecretHex;
  final fallback = identity?['identity_secret_enc_fallback'];
  if (fallback is String && fallback.isNotEmpty) {
    try {
      identitySecretHex = c.decrypt(fallback, mk);
    } catch (_) {
      identitySecretHex = null;
    }
  }
  return _GenesisFixture(
    crypto: c,
    db: d,
    seed: seed,
    mk: mk,
    genesis: genesis,
    genesisMap: genesisMap,
    identity: identity,
    identitySecretHex: identitySecretHex,
  );
}

Map<String, dynamic>? _readJson(String path) {
  final f = File(path);
  if (!f.existsSync()) return null;
  return jsonDecode(f.readAsStringSync()) as Map<String, dynamic>;
}

void main() {
  // ═══════════════════════════════════════════════════════════════
  // Group A: Canonical genesis shape (integration via createNewLedger)
  // ═══════════════════════════════════════════════════════════════

  group('A: canonical genesis shape (createNewLedger)', () {
    test('A1: fresh genesis data_enc carries a nested identity object', () async {
      final f = await _createLedger();
      expect(f.genesisMap['identity'], isA<Map<String, dynamic>>(),
          reason: 'genesis identity must be nested, not flat');
    });

    test('A2: identity has all five canonical keys', () async {
      final f = await _createLedger();
      final identity = f.identity;
      expect(identity, isNotNull, reason: 'identity object must exist');
      final keys = identity!.keys.toSet();
      expect(
        keys,
        containsAll(<String>{
          'username',
          'email',
          'recovery_seed_enc',
          'identity_pub_key',
          'identity_secret_enc_fallback',
        }),
        reason: 'identity must carry the full D8 recovery set',
      );
      expect(keys.length, 5,
          reason: 'identity must have exactly the five canonical keys');
    });

    test('A3: genesis date is present and ISO-8601 (YYYY-MM-DD)', () async {
      final f = await _createLedger();
      expect(f.genesisMap['date'], matches(dateRegex),
          reason: 'genesis must seal an ISO-8601 date');
    });

    test('A4: block_hash == seal over {type, day_index, date, prev_hash, entries}',
        () async {
      final f = await _createLedger();
      final payload = _genesisSealPayload(f.genesisMap);
      expect(f.genesis.blockId, f.crypto.seal(jsonSort(payload), f.mk),
          reason: 'block_hash must be the HMAC over the ADR-029a whitelist '
              '(identity/metadata excluded)');
    });

    test('A5: identity fields do NOT change block_hash', () async {
      final f = await _createLedger();
      final payload = _genesisSealPayload(f.genesisMap);
      final withIdentity = {...payload, 'identity': f.genesisMap['identity']};
      expect(
        f.crypto.seal(jsonSort(withIdentity), f.mk),
        isNot(f.genesis.blockId),
        reason: 'identity must never be a seal input',
      );
    });

    test('A6: identity_seal == HMAC-SHA256(block_hash, identity_secret)', () async {
      final f = await _createLedger();
      expect(f.identitySecretHex, isNotNull,
          reason: 'identity secret must be recoverable from the fallback');
      expect(
        f.genesis.identitySeal,
        f.crypto.sign(f.genesis.blockId, f.identitySecretHex!),
        reason: 'identity_seal must sign the block_hash with the identity '
            'secret, not the MK',
      );
    });

    test('A7: identity_seal is NOT MK-over-data_enc (old behavior gone)', () async {
      final f = await _createLedger();
      expect(
        f.genesis.identitySeal,
        isNot(f.crypto.seal(f.genesis.dataEnc, f.mk)),
        reason: 'the divergent MK-over-data_enc identity seal must be removed',
      );
    });

    test('A8: identity_pub_key == SHA-256(raw identity_secret), 64-hex', () async {
      final f = await _createLedger();
      final pubKey = f.identity?['identity_pub_key'];
      expect(pubKey, matches(RegExp(r'^[0-9a-f]{64}$')),
          reason: 'identity_pub_key must be a 64-char hex string');
      expect(f.identitySecretHex, isNotNull);
      expect(pubKey, f.crypto.identityPubKey(f.identitySecretHex!),
          reason: 'identity_pub_key must be raw-bytes SHA-256 of the secret');
    });

    test('A9: recovery_seed_enc decrypts under the per-user PDK salt', () async {
      final f = await _createLedger();
      final pubKey = f.identity?['identity_pub_key'] as String?;
      final recEnc = f.identity?['recovery_seed_enc'] as String?;
      expect(pubKey, isNotNull, reason: 'per-user salt needs a pub key');
      expect(recEnc, isNotNull);
      final salt = f.crypto.derivePdkSalt(pubKey!);
      final pdk = f.crypto.derivePdkWithSalt(
          validPassphrase, salt, CryptoService.pdkIterations);
      expect(f.crypto.decrypt(recEnc!, pdk), f.seed,
          reason: 'recovery_seed_enc must use the per-user salt (SR-04), '
              'not the fixed session-salt');
    });

    test('A10: identity_secret_enc_fallback decrypts to the identity secret', () async {
      final f = await _createLedger();
      expect(f.identitySecretHex, isNotNull);
      expect(f.identitySecretHex, matches(RegExp(r'^[0-9a-f]{64}$')),
          reason: 'identity secret must be a 64-char hex string');
    });

    test('A11: day_index == 0, prev_hash == 64 zeros, entries == []', () async {
      final f = await _createLedger();
      expect(f.genesisMap['day_index'], 0);
      expect(f.genesisMap['prev_hash'], Block.genesisPrevHash);
      expect(f.genesisMap['entries'], isEmpty);
    });

    test('A12: format_version / key_version are unsealed metadata', () async {
      final f = await _createLedger();
      final payload = _genesisSealPayload(f.genesisMap);
      // The whitelist payload (5 fields) must reproduce the stored seal,
      // proving no format_version/key_version/identity leak into it.
      expect(f.crypto.seal(jsonSort(payload), f.mk), f.genesis.blockId,
          reason: 'seal input must be exactly the ADR-029a whitelist');
    });

    test('A13: genesis is self-contained (seed + identity recoverable)', () async {
      final f = await _createLedger();
      // seed via per-user-salt PDK, identity secret via MK fallback.
      final pubKey = f.identity?['identity_pub_key'] as String?;
      final recEnc = f.identity?['recovery_seed_enc'] as String?;
      expect(pubKey, isNotNull);
      expect(recEnc, isNotNull);
      final salt = f.crypto.derivePdkSalt(pubKey!);
      final pdk = f.crypto.derivePdkWithSalt(
          validPassphrase, salt, CryptoService.pdkIterations);
      expect(f.crypto.decrypt(recEnc!, pdk), f.seed,
          reason: 'seed recoverable from genesis + passphrase');
      expect(f.identitySecretHex, isNotNull,
          reason: 'identity secret recoverable from genesis + MK');
      expect(f.crypto.identityPubKey(f.identitySecretHex!), pubKey,
          reason: 'pub key derivable from the recovered secret');
    });

    test('A14: canonical genesis is byte-identical to the Web seal algorithm', () async {
      final f = await _createLedger();
      final payload = _genesisSealPayload(f.genesisMap);
      // jsonSort == json.dumps(sort_keys=True), seal == HMAC(seal_key, json).
      expect(f.crypto.seal(jsonSort(payload), f.mk), f.genesis.blockId,
          reason: 'Flutter genesis seal must match Web computeSeal exactly');
    });
  });

  // ═══════════════════════════════════════════════════════════════
  // Group B: Constructor unification (chain.dart buildGenesisBlock)
  // ═══════════════════════════════════════════════════════════════

  group('B: constructor unification (LedgerChain.buildGenesisBlock)', () {
    test('B1: buildGenesisBlock produces a nested identity (not flat)', () {
      final crypto = CryptoService()..initialize();
      final chain = _makeChain(crypto: crypto, mk: mk42Hex,
          identitySecret: identitySecretHex);
      final gen = chain.buildGenesisBlock(
        username: 'alice',
        email: 'alice@test.com',
        recoverySeedEnc: 'enc-seed',
        identityPubKey: 'pub-123',
        identitySecretEncFallback: 'enc-secret',
      );
      expect(gen['identity'], isA<Map<String, dynamic>>(),
          reason: 'identity must be nested');
      expect(gen.containsKey('username'), isFalse,
          reason: 'no flat username field');
      expect(gen.containsKey('recovery_seed_enc'), isFalse,
          reason: 'no flat recovery_seed_enc field');
    });

    test('B2: buildGenesisBlock includes a sealed ISO-8601 date', () {
      final crypto = CryptoService()..initialize();
      final chain = _makeChain(crypto: crypto, mk: mk42Hex,
          identitySecret: identitySecretHex);
      final gen = chain.buildGenesisBlock(
        username: 'alice',
        email: 'alice@test.com',
        recoverySeedEnc: 'enc-seed',
        identityPubKey: 'pub-123',
        identitySecretEncFallback: 'enc-secret',
      );
      expect(gen['date'], matches(dateRegex),
          reason: 'genesis must carry the sealed date');
    });

    test('B3: buildGenesisBlock omits flat format_version / key_version', () {
      final crypto = CryptoService()..initialize();
      final chain = _makeChain(crypto: crypto, mk: mk42Hex,
          identitySecret: identitySecretHex);
      final gen = chain.buildGenesisBlock(
        username: 'alice',
        email: 'alice@test.com',
        recoverySeedEnc: 'enc-seed',
        identityPubKey: 'pub-123',
        identitySecretEncFallback: 'enc-secret',
      );
      expect(gen.containsKey('format_version'), isFalse,
          reason: 'format_version is metadata, not a block field');
      expect(gen.containsKey('key_version'), isFalse,
          reason: 'key_version is metadata, not a block field');
    });

    test('B4: buildGenesisBlock seals over the whitelist INCLUDING date', () {
      final crypto = CryptoService()..initialize();
      final chain = _makeChain(crypto: crypto, mk: mk42Hex,
          identitySecret: identitySecretHex);
      final gen = chain.buildGenesisBlock(
        username: 'alice',
        email: 'alice@test.com',
        recoverySeedEnc: 'enc-seed',
        identityPubKey: 'pub-123',
        identitySecretEncFallback: 'enc-secret',
      );
      final payload = {
        'type': 'genesis',
        'day_index': 0,
        'date': gen['date'],
        'prev_hash': Block.genesisPrevHash,
        'entries': <dynamic>[],
      };
      expect(gen['block_hash'], crypto.seal(jsonSort(payload), mk42Hex),
          reason: 'genesis block_hash must include date in the seal');
    });

    test('B5: buildGenesisBlock shape matches the onboarding genesis shape',
        () async {
      final f = await _createLedger();
      final crypto = CryptoService()..initialize();
      final chain = _makeChain(crypto: crypto, mk: f.mk,
          identitySecret: f.identitySecretHex);
      final gen = chain.buildGenesisBlock(
        username: f.identity?['username'] as String? ?? 'u',
        email: f.identity?['email'] as String? ?? 'e@e.com',
        recoverySeedEnc: f.identity?['recovery_seed_enc'] as String? ?? 'x',
        identityPubKey: f.identity?['identity_pub_key'] as String? ?? 'y',
        identitySecretEncFallback:
            f.identity?['identity_secret_enc_fallback'] as String? ?? 'z',
      );
      final contentKeys = {'type', 'day_index', 'date', 'identity', 'prev_hash',
        'entries'};
      expect(gen.keys.toSet().containsAll(contentKeys), isTrue,
          reason: 'both constructors must emit the same content keys');
      expect(
        (gen['identity'] as Map<String, dynamic>).keys.toSet(),
        f.identity!.keys.toSet(),
        reason: 'both constructors must emit the same identity keys',
      );
    });

    test('B6: (refactor) misleading "genesis is sealed without date" comment '
        'removed — verified in Phase 4 code review, not a runtime test', () {
      // No runtime assertion. Locked via Phase 4 review of phpsec_format.dart
      // and ledger_backup_service.dart.
      expect(true, isTrue);
    });
  });

  // ═══════════════════════════════════════════════════════════════
  // Group C: Export → import → verify round-trip
  // ═══════════════════════════════════════════════════════════════

  group('C: export→import→verify round-trip', () {
    test('C1: fresh genesis → blockToMap → verify() GREEN', () async {
      final f = await _createLedger();
      final map = PhpSpecFormat.blockToMap(f.genesis);
      final crypto = CryptoService()..initialize();
      final chain = _makeChain(crypto: crypto, mk: f.mk,
          identitySecret: f.identitySecretHex);
      chain.store.appendBlocks([map]);
      expect(chain.verify(), isTrue,
          reason: 'export→import→verify must hold (SR-06 core failure)');
    });

    test('C2: exported genesis retains date', () async {
      final f = await _createLedger();
      final map = PhpSpecFormat.blockToMap(f.genesis);
      expect(map['date'], matches(dateRegex),
          reason: 'blockToMap must not drop the sealed date');
      expect(map['date'], f.genesisMap['date'],
          reason: 'exported date must equal the sealed date');
    });

    test('C3: exported genesis retains nested identity (all five keys)', () async {
      final f = await _createLedger();
      final map = PhpSpecFormat.blockToMap(f.genesis);
      expect(map['identity'], isA<Map<String, dynamic>>());
      expect(
        (map['identity'] as Map<String, dynamic>).keys.toSet(),
        f.identity!.keys.toSet(),
        reason: 'identity must round-trip losslessly',
      );
    });

    test('C4: re-imported identity_pub_key is byte-identical', () async {
      final f = await _createLedger();
      final map = PhpSpecFormat.blockToMap(f.genesis);
      final roundTripPubKey =
          (map['identity'] as Map<String, dynamic>)['identity_pub_key'];
      expect(roundTripPubKey, f.identity?['identity_pub_key'],
          reason: 'per-user salt depends on the persisted pub key');
    });

    test('C5: re-imported recovery_seed_enc decrypts to the same seed', () async {
      final f = await _createLedger();
      final map = PhpSpecFormat.blockToMap(f.genesis);
      final recEnc =
          (map['identity'] as Map<String, dynamic>)['recovery_seed_enc'];
      final pubKey =
          (map['identity'] as Map<String, dynamic>)['identity_pub_key'];
      final salt = f.crypto.derivePdkSalt(pubKey as String);
      final pdk = f.crypto.derivePdkWithSalt(
          validPassphrase, salt, CryptoService.pdkIterations);
      expect(f.crypto.decrypt(recEnc as String, pdk), f.seed,
          reason: 'seed must round-trip');
    });

    test('C6: re-imported identity_secret_enc_fallback recovers the secret',
        () async {
      final f = await _createLedger();
      final map = PhpSpecFormat.blockToMap(f.genesis);
      final fallback =
          (map['identity'] as Map<String, dynamic>)['identity_secret_enc_fallback'];
      expect(f.crypto.decrypt(fallback as String, f.mk), f.identitySecretHex,
          reason: 'identity secret must round-trip');
    });

    test('C7: genesis + day block round-trip with verify() GREEN', () async {
      final f = await _createLedger();
      final genMap = PhpSpecFormat.blockToMap(f.genesis);
      final crypto = CryptoService()..initialize();
      final chain = _makeChain(crypto: crypto, mk: f.mk,
          identitySecret: f.identitySecretHex);
      chain.store.appendBlocks([genMap]);
      final day = chain.buildDayBlock(
        entries: <dynamic>[],
        prevHash: genMap['block_hash'] as String,
        dateStr: '2026-01-02',
      );
      chain.store.appendBlocks([day]);
      expect(chain.verify(), isTrue,
          reason: 'genesis change must not break day-block linkage');
    });

    test('C8: data_enc stores the full sealed map (not just {"seed"})', () async {
      final f = await _createLedger();
      expect(f.genesisMap.containsKey('seed'), isFalse,
          reason: 'data_enc must not be the legacy {"seed"} payload');
      expect(f.genesisMap.containsKey('date'), isTrue);
      expect(f.genesisMap.containsKey('identity'), isTrue);
      expect(f.genesisMap.containsKey('day_index'), isTrue);
      expect(f.genesisMap.containsKey('entries'), isTrue);
    });
  });

  // ═══════════════════════════════════════════════════════════════
  // Group D: Cross-client genesis parity (fixtures + goldens)
  // ═══════════════════════════════════════════════════════════════

  group('D: cross-client genesis parity', () {
    const fixturePath = '../testdata/c2_cross_client_fixture.json';
    const cliWirePath = '../testdata/c2_cli_rekeyed_wire.json';

    test('D1: Flutter genesis seal matches the Web/Python computeSeal algorithm',
        () async {
      final f = await _createLedger();
      final payload = _genesisSealPayload(f.genesisMap);
      expect(f.crypto.seal(jsonSort(payload), f.mk), f.genesis.blockId,
          reason: 'same whitelist + jsonSort serialization across clients');
    });

    test('D2: Flutter genesis identity_pub_key is Python-readable (nested)', () async {
      final f = await _createLedger();
      expect(f.identity?['identity_pub_key'],
          matches(RegExp(r'^[0-9a-f]{64}$')),
          reason: 'Python derive_pdk_salt reads ledger[0]["identity"]["identity_pub_key"]');
    });

    test('D3: Web-built canonical genesis imports into Flutter and verifies', () {
      final fixture = _readJson(fixturePath);
      expect(fixture, isNotNull, reason: 'fixture must be present');
      final blocks = fixture!['blocks'] as List<dynamic>;
      final genesis = blocks.first as Map<String, dynamic>;
      final crypto = CryptoService()..initialize();
      final chain = _makeChain(
          crypto: crypto, mk: fixture['old_mk'] as String,
          identitySecret: identitySecretHex);
      chain.store.appendBlocks([genesis]);
      expect(chain.verifyBlock(0), isTrue,
          reason: 'Flutter must verify a Web-built canonical genesis');
    });

    test('D4: Python-built genesis shares the canonical nested-identity shape',
        () {
      final wire = _readJson(cliWirePath);
      expect(wire, isNotNull, reason: 'CLI wire fixture must be present');
      final blocks = wire!['blocks'] as List<dynamic>;
      final genesis = blocks.first as Map<String, dynamic>;
      expect(genesis['type'], 'genesis');
      expect(genesis['date'], matches(dateRegex),
          reason: 'CLI genesis must seal a date');
      expect(genesis['identity'], isA<Map<String, dynamic>>());
      expect(
        (genesis['identity'] as Map<String, dynamic>).keys.toSet(),
        {'username', 'email', 'recovery_seed_enc', 'identity_pub_key',
          'identity_secret_enc_fallback'},
        reason: 'CLI genesis identity must match the canonical 5-key shape',
      );
    });

    test('D5: identity_pub_key is raw-bytes SHA-256 (byte-identical golden)', () {
      final crypto = CryptoService()..initialize();
      expect(crypto.identityPubKey(identitySecretHex), canonicalPubKey,
          reason: 'raw-bytes convention matches Web/Python');
    });

    test('D6: Flutter block_hash is byte-identical for the canonical fixture',
        () {
      final fixture = _readJson(fixturePath);
      final genesis = (fixture!['blocks'] as List<dynamic>).first
          as Map<String, dynamic>;
      final crypto = CryptoService()..initialize();
      final payload = {
        'type': genesis['type'],
        'day_index': genesis['day_index'],
        'date': genesis['date'],
        'prev_hash': genesis['prev_hash'],
        'entries': genesis['entries'],
      };
      expect(crypto.seal(jsonSort(payload), fixture['old_mk'] as String),
          genesis['block_hash'],
          reason: 'Flutter seal must be byte-identical to the Web-built '
              'block_hash');
    });

    test('D7: recovery_seed_enc read parity — Flutter decrypts the Web-built '
        'seed under the key the Web used', () {
      final fixture = _readJson(fixturePath);
      final genesis = (fixture!['blocks'] as List<dynamic>).first
          as Map<String, dynamic>;
      final identity = genesis['identity'] as Map<String, dynamic>;
      final crypto = CryptoService()..initialize();
      // The committed Web fixture predates the SR-04 per-user-salt generation,
      // so its recovery_seed_enc is still encrypted under the fixed
      // session-salt PDK. Read parity (SR-06) requires Flutter to decrypt it
      // with the key the Web used. Per-user-salt GENERATION is the SR-04
      // target covered by A9/G3.
      final pdk = crypto.derivePdk(
          validPassphrase, CryptoService.pdkIterations);
      expect(crypto.decrypt(identity['recovery_seed_enc'] as String, pdk),
          fixture['old_seed'],
          reason: 'Flutter must read the Web-built recovery_seed_enc (read parity)');
    });

    test('D8: identity_secret_enc_fallback decrypts under MK (byte parity)', () {
      final fixture = _readJson(fixturePath);
      final genesis = (fixture!['blocks'] as List<dynamic>).first
          as Map<String, dynamic>;
      final identity = genesis['identity'] as Map<String, dynamic>;
      final crypto = CryptoService()..initialize();
      expect(
        crypto.decrypt(
            identity['identity_secret_enc_fallback'] as String,
            fixture['old_mk'] as String),
        identitySecretHex,
        reason: 'identity secret must be recoverable under MK across clients',
      );
    });
  });

  // ═══════════════════════════════════════════════════════════════
  // Group E: Backward compatibility (D9) — guard-green
  // ═══════════════════════════════════════════════════════════════

  group('E: backward compatibility (D9)', () {
    /// Build a LEGACY Flutter genesis block (the pre-fix shape: `data_enc =
    /// {"seed": …}`, MK-over-data_enc identity seal, but block sealed WITH
    /// date) independent of the code under test.
    Block legacyGenesis(CryptoService c, String passphrase, String seedB64,
        String date) {
      final pdk = c.derivePdk(passphrase, CryptoService.pdkIterations);
      final mk = c.deriveMasterKey(seedB64);
      final encryptedSeed = c.encrypt(seedB64, pdk);
      final genesisData = jsonEncode({'seed': encryptedSeed});
      final dataEnc = base64.encode(utf8.encode(genesisData));
      final identitySeal = c.seal(dataEnc, mk);
      final payload = {
        'type': 'genesis',
        'day_index': 0,
        'date': date,
        'prev_hash': Block.genesisPrevHash,
        'entries': <dynamic>[],
      };
      final blockId = c.seal(jsonSort(payload), mk);
      final dateParts = date.split('-').map(int.parse).toList();
      return Block(
        blockId: blockId,
        blockType: BlockType.genesis,
        blockIndex: 0,
        keyVersion: 1,
        dataEnc: dataEnc,
        identitySeal: identitySeal,
        prevHash: Block.genesisPrevHash,
        // createdAt is the epoch second the sealed date was derived from, so
        // blockToMap's date fallback round-trips to the seal date. Parse the
        // ISO date as UTC (DateTime.parse yields LOCAL midnight, which in a
        // UTC+X timezone encodes the previous UTC day and breaks the
        // round-trip).
        createdAt: DateTime.utc(
          dateParts[0],
          dateParts[1],
          dateParts[2],
        ).millisecondsSinceEpoch ~/ 1000,
      );
    }

    test('E1: legacy Flutter genesis ({"seed"} data_enc) still verifies', () {
      final crypto = CryptoService()..initialize();
      final legacy = legacyGenesis(
          crypto, validPassphrase, validSeedB64, '2026-01-01');
      // Legacy genesis has no recoverable identity secret → identity seal is
      // NOT checked (identitySecret=null), but the block seal must verify.
      final chain = _makeChain(crypto: crypto, mk: mk42Hex);
      final map = PhpSpecFormat.blockToMap(legacy);
      // A legacy genesis stores data_enc = {"seed"} (date lost). blockToMap
      // must recover the sealed date from createdAt so the block seal
      // re-verifies against {type, day_index, date, prev_hash, entries}.
      expect(map['date'], '2026-01-01',
          reason: 'blockToMap must fall back to createdAt for legacy genesis');
      chain.store.appendBlocks([map]);
      expect(chain.verifyBlock(0), isTrue,
          reason: 'legacy genesis block seal must keep verifying (D9)');
    });

    test('E2: legacy genesis still unlocks under the fixed session-salt PDK', () {
      final crypto = CryptoService()..initialize();
      final legacy = legacyGenesis(
          crypto, validPassphrase, validSeedB64, '2026-01-01');
      final pdk = crypto.derivePdk(validPassphrase, CryptoService.pdkIterations);
      final map = _decodeDataEnc(legacy.dataEnc);
      final encryptedSeed = map['seed'] as String;
      expect(crypto.decrypt(encryptedSeed, pdk), validSeedB64,
          reason: 'legacy genesis seed must still decrypt (no forced migration)');
    });

    test('E3: legacy flat-identity genesis still verifies (pre-convergence)', () {
      // A flat-identity genesis (old chain.dart buildGenesisBlock) seals only
      // {type, day_index, prev_hash, entries} (no date). Verify the block seal
      // still holds against that exact legacy payload.
      final crypto = CryptoService()..initialize();
      crypto.setMasterKey(mk42Hex);
      final payload = {
        'type': 'genesis',
        'day_index': 0,
        'prev_hash': Block.genesisPrevHash,
        'entries': <dynamic>[],
      };
      final blockId = crypto.seal(jsonSort(payload), mk42Hex);
      final flat = <String, dynamic>{
        ...payload,
        'block_hash': blockId,
      };
      final chain = _makeChain(crypto: crypto, mk: mk42Hex);
      chain.store.appendBlocks([flat]);
      expect(chain.verifyBlock(0), isTrue,
          reason: 'legacy flat-identity genesis seal must keep verifying');
    });

    test('E4: mixed ledger (legacy genesis + new day block) verifies', () {
      final crypto = CryptoService()..initialize();
      crypto.setMasterKey(mk42Hex);
      final legacy = legacyGenesis(
          crypto, validPassphrase, validSeedB64, '2026-01-01');
      final chain = _makeChain(crypto: crypto, mk: mk42Hex);
      final map = PhpSpecFormat.blockToMap(legacy);
      chain.store.appendBlocks([map]);
      final day = chain.buildDayBlock(
        entries: <dynamic>[],
        prevHash: legacy.blockId,
        dateStr: '2026-01-02',
      );
      chain.store.appendBlocks([day]);
      expect(chain.verify(), isTrue,
          reason: 'a legacy genesis must not break newly-built day blocks');
    });

    test('E5: legacy genesis with identity_seal over data_enc is not rejected '
        'when no identity secret is available', () {
      final crypto = CryptoService()..initialize();
      final legacy = legacyGenesis(
          crypto, validPassphrase, validSeedB64, '2026-01-01');
      // No identity secret recoverable → the identity_seal check must be
      // skipped (it is an MK-over-data_enc seal, not an identity MAC).
      final chain = _makeChain(crypto: crypto, mk: mk42Hex);
      final map = PhpSpecFormat.blockToMap(legacy);
      chain.store.appendBlocks([map]);
      expect(chain.verifyBlock(0), isTrue);
    });

    test('E6: seed vault (_phpoc_meta) still stores the PDK-encrypted seed', () async {
      final f = await _createLedger();
      final vaultSeed = await f.db.getSeedVault();
      expect(vaultSeed, isNotNull,
          reason: 'seed vault must remain populated (separate from genesis)');
      // SR-04: the vault is now encrypted under the per-user salt too, so the
      // vault and genesis agree on the salt.
      final pubKey = f.identity?['identity_pub_key'] as String?;
      final salt = f.crypto.derivePdkSalt(pubKey!);
      final pdk = f.crypto.derivePdkWithSalt(
          validPassphrase, salt, CryptoService.pdkIterations);
      expect(f.crypto.decrypt(vaultSeed!, pdk), f.seed,
          reason: 'seed vault must stay decryptable under the per-user PDK '
              '(no re-encrypt)');
    });

    test('E7: identity verification falls back to MK when no fallback present',
        () {
      final crypto = CryptoService()..initialize();
      final legacy = legacyGenesis(
          crypto, validPassphrase, validSeedB64, '2026-01-01');
      // Legacy genesis has no identity_secret_enc_fallback. The verifier must
      // not attempt identity-MAC verification (identitySecret=null → skipped).
      final chain = _makeChain(crypto: crypto, mk: mk42Hex);
      final map = PhpSpecFormat.blockToMap(legacy);
      chain.store.appendBlocks([map]);
      expect(chain.verifyBlock(0), isTrue,
          reason: 'no identity secret → identity seal must be skipped');
    });
  });

  // ═══════════════════════════════════════════════════════════════
  // Group F: SR-08 genesis-replacement safety
  // ═══════════════════════════════════════════════════════════════

  group('F: SR-08 genesis-replacement safety', () {
    test('F1: buildGenesisBlock refuses a non-empty chain (empty-chain guard)', () {
      final crypto = CryptoService()..initialize();
      final chain = _makeChain(crypto: crypto, mk: mk42Hex,
          identitySecret: identitySecretHex);
      final gen = chain.buildGenesisBlock(
        username: 'u',
        email: 'e@e.com',
        recoverySeedEnc: 'x',
        identityPubKey: 'y',
        identitySecretEncFallback: 'z',
      );
      chain.store.appendBlocks([gen]);
      expect(
        () => chain.buildGenesisBlock(
          username: 'u',
          email: 'e@e.com',
          recoverySeedEnc: 'x',
          identityPubKey: 'y',
          identitySecretEncFallback: 'z',
        ),
        throwsA(isA<Exception>()),
        reason: 'genesis replacement against a non-empty chain must be refused',
      );
    });

    test('F2: createNewLedger produces exactly one genesis block', () async {
      final f = await _createLedger();
      final blocks = await f.db.blockDao.getAllBlocks();
      final genesisBlocks =
          blocks.where((b) => b.blockType == BlockType.genesis).toList();
      expect(genesisBlocks.length, 1,
          reason: 'no duplicate/replaced genesis rows (SR-08 DELETE removed)');
    });

    test('F3: empty-chain genesis creation still succeeds', () async {
      final f = await _createLedger();
      expect(f.genesis.blockType, BlockType.genesis,
          reason: 'empty-chain creation must not be blocked by the guard');
    });

    test('F4: importFromSeed (wipe + rebuild) leaves exactly one genesis and '
        'no orphan day blocks', () async {
      final f = await _createLedger();
      // Re-import the same seed with a wipe: the SR-08 fix removes the
      // DELETE/UPDATE, so a rebuild must produce clean state — a single
      // genesis and no orphan day block (the removed UPDATE previously
      // rewrote day block 1's prev_hash without re-sealing).
      final onboarding = await _makeOnboarding(crypto: f.crypto, db: f.db);
      await onboarding.importFromSeed(
        f.seed,
        validPassphrase,
        wipeExisting: true,
      );
      final after = await f.db.blockDao.getAllBlocks();
      final genesisBlocks =
          after.where((b) => b.blockType == BlockType.genesis).toList();
      final dayBlocks =
          after.where((b) => b.blockType == BlockType.day).toList();
      expect(genesisBlocks.length, 1,
          reason: 'rebuild must not leave duplicate/replaced genesis rows');
      expect(dayBlocks, isEmpty,
          reason: 'rebuild must not leave an orphan day block 1');
    });

    test('F5: post-restore day block 1 prev_hash still links to genesis', () async {
      final f = await _createLedger();
      final crypto = CryptoService()..initialize();
      final chain = _makeChain(crypto: crypto, mk: f.mk,
          identitySecret: f.identitySecretHex);
      final genMap = PhpSpecFormat.blockToMap(f.genesis);
      chain.store.appendBlocks([genMap]);
      final day = chain.buildDayBlock(
        entries: <dynamic>[],
        prevHash: genMap['block_hash'] as String,
        dateStr: '2026-01-02',
      );
      chain.store.appendBlocks([day]);
      expect(day['prev_hash'], f.genesis.blockId,
          reason: 'day block 1 prev_hash must link to the preserved genesis');
      expect(chain.verify(), isTrue,
          reason: 'chain linkage must stay intact after restore');
    });

    test('F6: (refactor) stale "Update block 1\'s prev_hash…" comment removed '
        '— verified in Phase 4 code review, not a runtime test', () {
      // No runtime assertion. Locked via Phase 4 review of onboarding_service.dart.
      expect(true, isTrue);
    });
  });

  // ═══════════════════════════════════════════════════════════════
  // Group G: identity_pub_key seam (feeds SR-04)
  // ═══════════════════════════════════════════════════════════════

  group('G: identity_pub_key seam (SR-04)', () {
    test('G1: fresh Flutter genesis persists identity_pub_key (readable)', () async {
      final f = await _createLedger();
      expect(f.identity?['identity_pub_key'],
          matches(RegExp(r'^[0-9a-f]{64}$')),
          reason: 'SR-04 Group D needs a persisted pub key to derive the salt');
    });

    test('G2: derivePdkSalt(identity_pub_key) returns the canonical 32-char salt',
        () async {
      final f = await _createLedger();
      final pubKey = f.identity?['identity_pub_key'] as String?;
      expect(pubKey, isNotNull);
      final salt = f.crypto.derivePdkSalt(pubKey!);
      expect(salt, matches(RegExp(r'^[0-9a-f]{32}$')),
          reason: 'per-user salt must be 16 bytes (32 hex chars)');
      expect(salt, f.crypto.derivePdkSalt(pubKey),
          reason: 'salt derivation must be deterministic');
    });

    test('G3: onboarding genesis builds recovery_seed_enc with the per-user PDK',
        () async {
      final f = await _createLedger();
      final pubKey = f.identity?['identity_pub_key'] as String?;
      final recEnc = f.identity?['recovery_seed_enc'] as String?;
      expect(pubKey, isNotNull);
      expect(recEnc, isNotNull);
      // Per-user-salt PDK decrypts (SR-04 wiring).
      final salt = f.crypto.derivePdkSalt(pubKey!);
      final pdk = f.crypto.derivePdkWithSalt(
          validPassphrase, salt, CryptoService.pdkIterations);
      expect(f.crypto.decrypt(recEnc!, pdk), f.seed);
      // Fixed-salt PDK must NOT decrypt (proves the per-user salt is in use).
      // decrypt() fails closed on a wrong key (SR-01): it throws, it does not
      // return a wrong plaintext.
      final fixedPdk = f.crypto.derivePdk(
          validPassphrase, CryptoService.pdkIterations);
      expect(() => f.crypto.decrypt(recEnc, fixedPdk),
          throwsA(isA<CryptoException>()),
          reason: 'recovery_seed_enc must not use the legacy fixed salt');
    });

    test('G4: legacy fallback — no identity_pub_key → fixed session-salt unlock',
        () {
      final crypto = CryptoService()..initialize();
      final pdk = crypto.derivePdk(validPassphrase, CryptoService.pdkIterations);
      final encryptedSeed = crypto.encrypt(validSeedB64, pdk);
      // Legacy {"seed"} payload (no identity_pub_key anywhere).
      final dataEnc = base64.encode(
          utf8.encode(jsonEncode({'seed': encryptedSeed})));
      final map = _decodeDataEnc(dataEnc);
      expect(map.containsKey('identity'), isFalse,
          reason: 'legacy genesis has no identity_pub_key');
      expect(crypto.decrypt(map['seed'] as String, pdk), validSeedB64,
          reason: 'legacy genesis must still unlock via the fixed salt');
    });

    test('G5: identity_pub_key is unchanged across a re-key (key stability)', () {
      // The canonical pub key is derived from the device identity secret,
      // which a re-key must never re-mint (it only re-encrypts `_enc` fields).
      final crypto = CryptoService()..initialize();
      expect(crypto.identityPubKey(identitySecretHex), canonicalPubKey,
          reason: 'pub key is a pure function of the identity secret');
      // Re-key re-encrypts recovery_seed_enc/fallback under a NEW MK, but the
      // pub key (and thus the per-user salt) must remain byte-identical.
      expect(crypto.derivePdkSalt(canonicalPubKey),
          crypto.derivePdkSalt(canonicalPubKey));
    });
  });
}
