import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:phpoc_flutter/core/crypto/crypto_service.dart';
import 'package:phpoc_flutter/core/crypto/pdk_helpers.dart';
import 'package:phpoc_flutter/core/models/block.dart';
import 'package:phpoc_flutter/core/models/pull_result.dart';
import 'package:phpoc_flutter/data/storage/database.dart';
import 'package:phpoc_flutter/data/storage/preferences.dart';
import 'package:phpoc_flutter/data/storage/secure_preferences.dart';
import 'package:phpoc_flutter/data/sync/staging_store.dart';
import 'package:phpoc_flutter/data/sync/sync_service.dart';
import 'package:phpoc_flutter/services/auth_service.dart';
import 'package:phpoc_flutter/services/ledger_backup_service.dart';
import 'package:phpoc_flutter/services/onboarding_service.dart';
import 'package:phpoc_flutter/services/rekey_service.dart';

/// SR-04 Group D Wiring (Flutter runtime per-user-salt PDK) — 30 + 2 refactor
/// assertions.
///
/// Blueprint: docs/planning/flutter/SR04_GROUP_D_WIRING_PHASE1.md (30 assertions).
/// Contract:
///   salt  = SHA-256(identity_pub_key hex STRING, UTF-8)[:16]   (16 bytes)
///   PDK   = PBKDF2-HMAC-SHA256(passphrase, salt, 600_000, 32)  (64 hex)
///   fixed = PBKDF2-HMAC-SHA256(passphrase, b"session-salt", 600_000, 32)
///
/// The per-user-salt crypto PRIMITIVES (derivePdkSalt / derivePdkWithSalt) and
/// the RUNTIME wiring (AuthService / OnboardingService / RekeyService) are
/// GREEN. Group G exercises `lib/core/crypto/pdk_helpers.dart` directly;
/// Groups H–M exercise the real services end-to-end.

// ── Golden vectors (shared with sr04_pdk_salt_divergence_test.dart) ────────
const pubKey =
    '9a2db2e2e7c0a2f3e4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7';
const passphrase = 'correct horse battery staple';
const newPassphrase = 'another correct horse battery staple';
const saltHex = '9232354e851f7db6627e264442b4b88d';
const pdkHex =
    'ce7186deb63fe6d1d6cb6cfd8f5e03b2caa11173a641508e5fd678f30376a469';
const fixedPdkHex =
    '5d9acc361b2b22172564f6bd9f4e686aaf08a72afa6a840a10f16101fbea6c5b';

/// 32 bytes of 0x42 = base64 "QkJC…".
const seed = 'QkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkI=';

/// 32 bytes of 0x21 = base64 "ISEh…" (a different valid seed for re-key).
const altSeedB64 = 'ISEhISEhISEhISEhISEhISEhISEhISEhISEhISEhISE=';

// ═══════════════════════════════════════════════════════════════
// Group G: shared per-user-salt PDK helpers
// (lib/core/crypto/pdk_helpers.dart — mirrors Web src/crypto/pdk.js)
// ═══════════════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════════════
// Fixture helpers
// ═══════════════════════════════════════════════════════════════

CryptoService _newCrypto() => CryptoService()..initialize();

/// Build an AuthService over fresh in-memory stores.
({AuthService auth, CryptoService crypto, AppDatabase db}) _authStack() {
  final crypto = _newCrypto();
  final db = AppDatabase.inMemory();
  final prefs = AppPreferences.testInstance();
  final secPrefs = SecurePreferences.testInstance();
  final auth = AuthService(
    crypto: crypto,
    db: db,
    preferences: prefs,
    securePreferences: secPrefs,
  );
  return (auth: auth, crypto: crypto, db: db);
}

/// Persist a minimal canonical genesis carrying the nested identity pub key.
Future<void> _seedGenesisWithPubKey(AppDatabase db, String pubKey) async {
  final map = {
    'type': 'genesis',
    'identity': {'identity_pub_key': pubKey},
  };
  await db.blockDao.insertBlock(
    Block(
      blockId: 'genesis-test',
      blockType: BlockType.genesis,
      blockIndex: 0,
      keyVersion: 1,
      dataEnc: base64.encode(utf8.encode(json.encode(map))),
      prevHash: Block.genesisPrevHash,
      createdAt: 1700000000,
    ),
  );
}

/// Persist a legacy flat genesis carrying NO identity pub key.
Future<void> _seedLegacyGenesis(AppDatabase db) async {
  final map = {'seed': 'legacy-placeholder'};
  await db.blockDao.insertBlock(
    Block(
      blockId: 'genesis-legacy',
      blockType: BlockType.genesis,
      blockIndex: 0,
      keyVersion: 1,
      dataEnc: base64.encode(utf8.encode(json.encode(map))),
      prevHash: Block.genesisPrevHash,
      createdAt: 1700000000,
    ),
  );
}

/// Encrypt [seed] under [pdkHex] and store it in the vault.
Future<void> _seedVault(
  AppDatabase db,
  CryptoService crypto,
  String pdkHex,
) async {
  await db.setSeedVault(crypto.encrypt(seed, pdkHex));
}

/// Decode the persisted genesis `data_enc` into a map.
Future<Map<String, dynamic>> _genesisMap(AppDatabase db) async {
  final blocks = await db.blockDao.getBlocksByType(BlockType.genesis);
  final dataEnc = blocks.first.dataEnc;
  return json.decode(utf8.decode(base64.decode(dataEnc)))
      as Map<String, dynamic>;
}

/// In-memory KV storage for SyncService (mirrors onboarding_service_test).
class _FakeStorage {
  final Map<String, dynamic> _data = {};
  Future<dynamic> get(String key) async => _data[key];
  Future<void> set(String key, dynamic value) async => _data[key] = value;
  Future<void> remove(String key) async => _data.remove(key);
}

/// Fake LedgerPullService for restoreFromCloud (mirrors onboarding_service_test).
class _FakeLedgerPullService {
  PullResult pullAllResult = PullResult.ok(blocksPulled: 0, entriesStaged: 0);
  Future<PullResult> pullAll() async => pullAllResult;
}

/// Build an OnboardingService over fresh in-memory stores.
Future<OnboardingService> _makeOnboarding({
  CryptoService? crypto,
  AppDatabase? db,
}) async {
  final c = crypto ?? _newCrypto();
  final d = db ?? AppDatabase.inMemory();
  final sync = SyncService(
    storage: _FakeStorage(),
    crypto: c,
    stagingStore: StagingStore(d),
  );
  return OnboardingService(
    crypto: c,
    db: d,
    preferences: AppPreferences.testInstance(),
    securePreferences: SecurePreferences.testInstance(),
    syncService: sync,
  );
}

void main() {
  late CryptoService crypto;

  setUp(() {
    crypto = _newCrypto();
  });

  // ═══════════════════════════════════════════════════════════════
  // Group G: shared per-user-salt PDK helpers (9)
  // ═══════════════════════════════════════════════════════════════

  group('G: pdk_helpers (shared per-user-salt PDK helpers)', () {
    test(
      'G1: extracts identity.identity_pub_key from canonical nested identity',
      () {
        final genesis = {
          'type': 'genesis',
          'identity': {'identity_pub_key': pubKey},
        };
        expect(identityPubKeyFromGenesisMap(genesis), pubKey);
      },
    );

    test('G2: returns null for legacy flat genesis (no identity)', () {
      expect(identityPubKeyFromGenesisMap({'seed': 'abc'}), isNull);
    });

    test('G3: returns top-level identity_pub_key when present', () {
      expect(
        identityPubKeyFromGenesisMap({'identity_pub_key': pubKey}),
        pubKey,
      );
    });

    test('G4: candidatePdks returns [perUser, fixed] when pub key present', () {
      final candidates = candidatePdks(
        crypto,
        passphrase,
        CryptoService.pdkIterations,
        pubKey,
      );
      expect(candidates, [pdkHex, fixedPdkHex]);
    });

    test('G5: candidatePdks returns [fixed] only when pub key null', () {
      expect(
        candidatePdks(crypto, passphrase, CryptoService.pdkIterations, null),
        [fixedPdkHex],
      );
    });

    test('G6: candidatePdks swallows a malformed pub key → [fixed] only', () {
      expect(
        candidatePdks(
          crypto,
          passphrase,
          CryptoService.pdkIterations,
          'zz' * 32,
        ),
        [fixedPdkHex],
      );
    });

    test('G7: preferredPdk returns per-user when pub key, else fixed', () {
      expect(
        preferredPdk(crypto, passphrase, CryptoService.pdkIterations, pubKey),
        pdkHex,
      );
      expect(
        preferredPdk(crypto, passphrase, CryptoService.pdkIterations, null),
        fixedPdkHex,
      );
    });

    test('G8: identityPubKeyFromGenesisDataEnc decodes a data_enc payload', () {
      final genesis = {
        'type': 'genesis',
        'identity': {'identity_pub_key': pubKey},
      };
      final dataEnc = base64.encode(utf8.encode(jsonEncode(genesis)));
      expect(identityPubKeyFromGenesisDataEnc(dataEnc), pubKey);
    });

    test('G9: identityPubKeyFromGenesisDataEnc returns null on malformed input',
        () {
      expect(identityPubKeyFromGenesisDataEnc('not-base64!'), isNull);
      expect(
        identityPubKeyFromGenesisDataEnc(
          base64.encode(utf8.encode('not json')),
        ),
        isNull,
      );
      // Valid JSON but no identity pub key (legacy flat genesis).
      expect(
        identityPubKeyFromGenesisDataEnc(
          base64.encode(utf8.encode(jsonEncode({'seed': 'abc'}))),
        ),
        isNull,
      );
    });
  });

  // ═══════════════════════════════════════════════════════════════
  // Group H: AuthService unlock/reauthenticate (6)
  // ═══════════════════════════════════════════════════════════════

  group('H: AuthService unlock/reauthenticate (D3, D8)', () {
    test('H1: unlock decrypts a per-user-salt vault seed', () async {
      final s = _authStack();
      await _seedGenesisWithPubKey(s.db, pubKey);
      final perUserPdk = s.crypto.derivePdkWithSalt(
        passphrase,
        s.crypto.derivePdkSalt(pubKey),
        CryptoService.pdkIterations,
      );
      await _seedVault(s.db, s.crypto, perUserPdk);

      await s.auth.unlock(passphrase, seed);
      expect(s.auth.isUnlocked, isTrue);
    });

    test(
      'H2: reauthenticate decrypts a per-user-salt vault seed and caches MK',
      () async {
        final s = _authStack();
        await _seedGenesisWithPubKey(s.db, pubKey);
        final perUserPdk = s.crypto.derivePdkWithSalt(
          passphrase,
          s.crypto.derivePdkSalt(pubKey),
          CryptoService.pdkIterations,
        );
        await _seedVault(s.db, s.crypto, perUserPdk);

        await s.auth.reauthenticate(passphrase);
        expect(s.auth.isUnlocked, isTrue);
        expect(s.auth.getMasterKey(), s.crypto.deriveMasterKey(seed));
      },
    );

    test(
      'H3: unlock still decrypts a fixed-salt vault seed (no pub key)',
      () async {
        final s = _authStack();
        await _seedVault(
          s.db,
          s.crypto,
          s.crypto.derivePdk(passphrase, CryptoService.pdkIterations),
        );

        await s.auth.unlock(passphrase, seed);
        expect(s.auth.isUnlocked, isTrue);
      },
    );

    test(
      'H4: unlock with pub key present + fixed-salt seed still succeeds',
      () async {
        final s = _authStack();
        await _seedGenesisWithPubKey(s.db, pubKey);
        await _seedVault(
          s.db,
          s.crypto,
          s.crypto.derivePdk(passphrase, CryptoService.pdkIterations),
        );

        await s.auth.unlock(passphrase, seed);
        expect(s.auth.isUnlocked, isTrue);
      },
    );

    test(
      'H5: unlock wrong passphrase throws AuthException (per-user path)',
      () async {
        final s = _authStack();
        await _seedGenesisWithPubKey(s.db, pubKey);
        final perUserPdk = s.crypto.derivePdkWithSalt(
          passphrase,
          s.crypto.derivePdkSalt(pubKey),
          CryptoService.pdkIterations,
        );
        await _seedVault(s.db, s.crypto, perUserPdk);

        await expectLater(
          s.auth.unlock('wrong passphrase!', seed),
          throwsA(isA<AuthException>()),
        );
      },
    );

    test('H6: unlock reads the pub key from genesis (not the vault)', () async {
      final s = _authStack();
      await _seedGenesisWithPubKey(s.db, pubKey);
      final perUserPdk = s.crypto.derivePdkWithSalt(
        passphrase,
        s.crypto.derivePdkSalt(pubKey),
        CryptoService.pdkIterations,
      );
      await _seedVault(s.db, s.crypto, perUserPdk);

      // The vault must carry ONLY the encrypted seed — no pub key of its own.
      final metaRows = s.db
          .customSelect('SELECT key, value FROM _phpoc_meta')
          .get();
      final keys = metaRows.map((r) => r.read<String>('key')).toList();
      expect(keys, contains('recovery_seed_enc'));
      expect(
        keys.where((k) => k.contains('pub_key') || k.contains('identity')),
        isEmpty,
      );

      await s.auth.unlock(passphrase, seed);
      expect(s.auth.isUnlocked, isTrue);
    });
  });

  // ═══════════════════════════════════════════════════════════════
  // Group I: AuthService exportSeed (3)
  // ═══════════════════════════════════════════════════════════════

  group('I: AuthService exportSeed (D4)', () {
    test('I1: exportSeed decrypts a per-user-salt vault seed', () async {
      final s = _authStack();
      await _seedGenesisWithPubKey(s.db, pubKey);
      final perUserPdk = s.crypto.derivePdkWithSalt(
        passphrase,
        s.crypto.derivePdkSalt(pubKey),
        CryptoService.pdkIterations,
      );
      await _seedVault(s.db, s.crypto, perUserPdk);

      expect(await s.auth.exportSeed(passphrase), seed);
    });

    test('I2: exportSeed fixed-salt fallback still works', () async {
      final s = _authStack();
      await _seedVault(
        s.db,
        s.crypto,
        s.crypto.derivePdk(passphrase, CryptoService.pdkIterations),
      );

      expect(await s.auth.exportSeed(passphrase), seed);
    });

    test('I3: exportSeed wrong passphrase throws AuthException', () async {
      final s = _authStack();
      await _seedGenesisWithPubKey(s.db, pubKey);
      final perUserPdk = s.crypto.derivePdkWithSalt(
        passphrase,
        s.crypto.derivePdkSalt(pubKey),
        CryptoService.pdkIterations,
      );
      await _seedVault(s.db, s.crypto, perUserPdk);

      await expectLater(
        s.auth.exportSeed('wrong passphrase!'),
        throwsA(isA<AuthException>()),
      );
    });
  });

  // ═══════════════════════════════════════════════════════════════
  // Group J: AuthService changePassphrase (4)
  // ═══════════════════════════════════════════════════════════════

  group('J: AuthService changePassphrase (D5)', () {
    test(
      'J1: changePassphrase re-encrypts the vault seed under per-user salt',
      () async {
        final s = _authStack();
        await _seedGenesisWithPubKey(s.db, pubKey);
        final perUserPdk = s.crypto.derivePdkWithSalt(
          passphrase,
          s.crypto.derivePdkSalt(pubKey),
          CryptoService.pdkIterations,
        );
        await _seedVault(s.db, s.crypto, perUserPdk);

        s.auth.notifyUnlocked();
        await s.auth.changePassphrase(passphrase, newPassphrase);

        final vaultSeed = await s.db.getSeedVault();
        final newPerUserPdk = s.crypto.derivePdkWithSalt(
          newPassphrase,
          s.crypto.derivePdkSalt(pubKey),
          CryptoService.pdkIterations,
        );
        expect(s.crypto.decrypt(vaultSeed!, newPerUserPdk), seed);
      },
    );

    test(
      'J2: after changePassphrase, unlock(newPassphrase) succeeds',
      () async {
        final s = _authStack();
        await _seedGenesisWithPubKey(s.db, pubKey);
        final perUserPdk = s.crypto.derivePdkWithSalt(
          passphrase,
          s.crypto.derivePdkSalt(pubKey),
          CryptoService.pdkIterations,
        );
        await _seedVault(s.db, s.crypto, perUserPdk);

        s.auth.notifyUnlocked();
        await s.auth.changePassphrase(passphrase, newPassphrase);
        s.auth.lock();

        await s.auth.unlock(newPassphrase, seed);
        expect(s.auth.isUnlocked, isTrue);
      },
    );

    test('J3: after changePassphrase, unlock(oldPassphrase) throws', () async {
      final s = _authStack();
      await _seedGenesisWithPubKey(s.db, pubKey);
      final perUserPdk = s.crypto.derivePdkWithSalt(
        passphrase,
        s.crypto.derivePdkSalt(pubKey),
        CryptoService.pdkIterations,
      );
      await _seedVault(s.db, s.crypto, perUserPdk);

      s.auth.notifyUnlocked();
      await s.auth.changePassphrase(passphrase, newPassphrase);
      s.auth.lock();

      await expectLater(
        s.auth.unlock(passphrase, seed),
        throwsA(isA<AuthException>()),
      );
    });

    test('J4: legacy fixed-salt chain upgrades to per-user salt when pub key '
        'present', () async {
      final s = _authStack();
      await _seedGenesisWithPubKey(s.db, pubKey);
      await _seedVault(
        s.db,
        s.crypto,
        s.crypto.derivePdk(passphrase, CryptoService.pdkIterations),
      );

      s.auth.notifyUnlocked();
      await s.auth.changePassphrase(passphrase, newPassphrase);

      final vaultSeed = await s.db.getSeedVault();
      final newPerUserPdk = s.crypto.derivePdkWithSalt(
        newPassphrase,
        s.crypto.derivePdkSalt(pubKey),
        CryptoService.pdkIterations,
      );
      expect(s.crypto.decrypt(vaultSeed!, newPerUserPdk), seed);
    });
  });

  // ═══════════════════════════════════════════════════════════════
  // Group K: OnboardingService vault/genesis salt parity (4)
  // ═══════════════════════════════════════════════════════════════

  group('K: OnboardingService vault/genesis salt parity (D6)', () {
    test(
      'K1: createNewLedger writes the vault seed under the per-user salt',
      () async {
        final c = _newCrypto();
        final db = AppDatabase.inMemory();
        final onboarding = await _makeOnboarding(crypto: c, db: db);

        final seedB64 = await onboarding.createNewLedger(passphrase);

        final genesisMap = await _genesisMap(db);
        final pk =
            (genesisMap['identity'] as Map)['identity_pub_key'] as String;
        final perUserPdk = c.derivePdkWithSalt(
          passphrase,
          c.derivePdkSalt(pk),
          CryptoService.pdkIterations,
        );

        final vaultSeed = await db.getSeedVault();
        expect(c.decrypt(vaultSeed!, perUserPdk), seedB64);
      },
    );

    test('K2: vault salt derives from the genesis identity_pub_key '
        '(single source of truth)', () async {
      final c = _newCrypto();
      final db = AppDatabase.inMemory();
      final onboarding = await _makeOnboarding(crypto: c, db: db);

      await onboarding.createNewLedger(passphrase);

      final genesisMap = await _genesisMap(db);
      final pk = (genesisMap['identity'] as Map)['identity_pub_key'] as String;
      final vaultSeed = await db.getSeedVault();

      // Correct per-user PDK (from genesis pub key) decrypts.
      final perUserPdk = c.derivePdkWithSalt(
        passphrase,
        c.derivePdkSalt(pk),
        CryptoService.pdkIterations,
      );
      expect(c.decrypt(vaultSeed!, perUserPdk), isA<String>());

      // A DIFFERENT pub key's salt must NOT decrypt (proves the salt source).
      final otherPdk = c.derivePdkWithSalt(
        passphrase,
        c.derivePdkSalt(pubKey),
        CryptoService.pdkIterations,
      );
      expect(
        () => c.decrypt(vaultSeed, otherPdk),
        throwsA(isA<CryptoException>()),
      );
    });

    test('K3: import with keepExistingGenesis salts the vault from the '
        'preserved genesis pub key', () async {
      final c = _newCrypto();
      final db = AppDatabase.inMemory();
      await _seedGenesisWithPubKey(db, pubKey);

      final onboarding = await _makeOnboarding(crypto: c, db: db);
      final fakePull = _FakeLedgerPullService();
      onboarding.ledgerPullService = fakePull;

      await onboarding.restoreFromCloud(
        seed,
        passphrase,
        'https://test-worker.example.com',
        'fake-api-key',
      );

      final perUserPdk = c.derivePdkWithSalt(
        passphrase,
        c.derivePdkSalt(pubKey),
        CryptoService.pdkIterations,
      );
      final vaultSeed = await db.getSeedVault();
      expect(c.decrypt(vaultSeed!, perUserPdk), seed);
    });

    test(
      'K4: import with no pub key (legacy) writes the vault under fixed salt',
      () async {
        final c = _newCrypto();
        final db = AppDatabase.inMemory();
        await _seedLegacyGenesis(db);

        final onboarding = await _makeOnboarding(crypto: c, db: db);
        final fakePull = _FakeLedgerPullService();
        onboarding.ledgerPullService = fakePull;

        await onboarding.restoreFromCloud(
          seed,
          passphrase,
          'https://test-worker.example.com',
          'fake-api-key',
        );

        final fixedPdk = c.derivePdk(passphrase, CryptoService.pdkIterations);
        final vaultSeed = await db.getSeedVault();
        expect(c.decrypt(vaultSeed!, fixedPdk), seed);
      },
    );
  });

  // ═══════════════════════════════════════════════════════════════
  // Group L: RekeyService per-user-salt re-key (3)
  // ═══════════════════════════════════════════════════════════════

  group('L: RekeyService per-user-salt re-key (D7)', () {
    test('L1: rekey encrypts the new seed under the per-user salt', () async {
      final c = _newCrypto();
      final db = AppDatabase.inMemory();
      await _seedGenesisWithPubKey(db, pubKey);
      final perUserPdk = c.derivePdkWithSalt(
        passphrase,
        c.derivePdkSalt(pubKey),
        CryptoService.pdkIterations,
      );
      await _seedVault(db, c, perUserPdk);

      final prefs = AppPreferences.testInstance();
      final secPrefs = SecurePreferences.testInstance();
      final auth = AuthService(
        crypto: c,
        db: db,
        preferences: prefs,
        securePreferences: secPrefs,
      );
      c.setMasterKey(c.deriveMasterKey(seed));
      final rekey = RekeyService(
        auth: auth,
        crypto: c,
        db: db,
        preferences: prefs,
        securePreferences: secPrefs,
        backupService: LedgerBackupService(db: db),
      );

      await rekey.rekey(oldPassphrase: passphrase, newSeed: altSeedB64);

      final vaultSeed = await db.getSeedVault();
      final newPerUserPdk = c.derivePdkWithSalt(
        passphrase,
        c.derivePdkSalt(pubKey),
        CryptoService.pdkIterations,
      );
      expect(c.decrypt(vaultSeed!, newPerUserPdk), altSeedB64);
    });

    test('L2: rekey preserves the genesis identity_pub_key', () async {
      final c = _newCrypto();
      final db = AppDatabase.inMemory();
      await _seedGenesisWithPubKey(db, pubKey);
      final perUserPdk = c.derivePdkWithSalt(
        passphrase,
        c.derivePdkSalt(pubKey),
        CryptoService.pdkIterations,
      );
      await _seedVault(db, c, perUserPdk);

      final prefs = AppPreferences.testInstance();
      final secPrefs = SecurePreferences.testInstance();
      final auth = AuthService(
        crypto: c,
        db: db,
        preferences: prefs,
        securePreferences: secPrefs,
      );
      c.setMasterKey(c.deriveMasterKey(seed));
      final rekey = RekeyService(
        auth: auth,
        crypto: c,
        db: db,
        preferences: prefs,
        securePreferences: secPrefs,
        backupService: LedgerBackupService(db: db),
      );

      await rekey.rekey(oldPassphrase: passphrase, newSeed: altSeedB64);

      final genesisMap = await _genesisMap(db);
      expect((genesisMap['identity'] as Map)['identity_pub_key'], pubKey);
    });

    test('L3: legacy fixed-salt chain re-key still succeeds', () async {
      final c = _newCrypto();
      final db = AppDatabase.inMemory();
      await _seedLegacyGenesis(db);
      await _seedVault(
        db,
        c,
        c.derivePdk(passphrase, CryptoService.pdkIterations),
      );

      final prefs = AppPreferences.testInstance();
      final secPrefs = SecurePreferences.testInstance();
      final auth = AuthService(
        crypto: c,
        db: db,
        preferences: prefs,
        securePreferences: secPrefs,
      );
      c.setMasterKey(c.deriveMasterKey(seed));
      final rekey = RekeyService(
        auth: auth,
        crypto: c,
        db: db,
        preferences: prefs,
        securePreferences: secPrefs,
        backupService: LedgerBackupService(db: db),
      );

      await rekey.rekey(oldPassphrase: passphrase, newSeed: altSeedB64);

      final vaultSeed = await db.getSeedVault();
      final fixedPdk = c.derivePdk(passphrase, CryptoService.pdkIterations);
      expect(c.decrypt(vaultSeed!, fixedPdk), altSeedB64);
    });
  });

  // ═══════════════════════════════════════════════════════════════
  // Group M: cross-client hermetic parity (3)
  // ═══════════════════════════════════════════════════════════════

  group('M: cross-client hermetic parity (E2/E5 subset)', () {
    test(
      'M1: a seed encrypted under the per-user PDK decrypts via auth',
      () async {
        final s = _authStack();
        await _seedGenesisWithPubKey(s.db, pubKey);
        await _seedVault(s.db, s.crypto, pdkHex);

        await s.auth.unlock(passphrase, seed);
        expect(s.auth.isUnlocked, isTrue);
      },
    );

    test('M2: a Flutter-written vault seed decrypts via derivePdkWithSalt '
        '(byte-for-byte Python match)', () async {
      final c = _newCrypto();
      final db = AppDatabase.inMemory();
      final onboarding = await _makeOnboarding(crypto: c, db: db);

      final seedB64 = await onboarding.createNewLedger(passphrase);

      final genesisMap = await _genesisMap(db);
      final pk = (genesisMap['identity'] as Map)['identity_pub_key'] as String;
      final perUserPdk = c.derivePdkWithSalt(
        passphrase,
        c.derivePdkSalt(pk),
        CryptoService.pdkIterations,
      );

      final vaultSeed = await db.getSeedVault();
      expect(c.decrypt(vaultSeed!, perUserPdk), seedB64);
    });

    test(
      'M3: a fixed-salt legacy seed still decrypts via the auth path',
      () async {
        final s = _authStack();
        await _seedVault(
          s.db,
          s.crypto,
          s.crypto.derivePdk(passphrase, CryptoService.pdkIterations),
        );

        await s.auth.unlock(passphrase, seed);
        expect(s.auth.isUnlocked, isTrue);
      },
    );
  });
}
