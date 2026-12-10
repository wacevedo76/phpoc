import 'package:flutter_test/flutter_test.dart';
import 'package:phpoc_flutter/core/crypto/crypto_service.dart';

/// SR-04 PDK Salt Divergence — Phase 2 (RED) tests for phpoc-flutter.
///
/// Asserts the per-user-salt contract from
/// docs/planning/SR04_PDK_SALT_DIVERGENCE_PHASE1.md.
///
/// Cross-client contract:
///   salt = SHA-256(identity_pub_key hex STRING, UTF-8)[:16]   (16 bytes)
///   PDK  = PBKDF2-HMAC-SHA256(passphrase, salt, 600_000, 32)  (legacy 100_000)
///
/// `CryptoService` today derives the PDK with the fixed "session-salt"
/// (`derivePdk`). The per-user methods `derivePdkSalt` / `derivePdkWithSalt`
/// do NOT exist yet — the local helpers below dispatch them via `dynamic` so
/// this file compiles now and throws `NoSuchMethodError` (RED) until Phase 3
/// adds the methods to `CryptoService`.
///
/// Group D (auth/onboarding/rekey wiring) is intentionally deferred: the
/// Flutter local DB has no persisted `identity_pub_key` to salt from, so the
/// pub-key source is a Phase 3 design decision (see SESSION_HANDOFF.md).

// ── Golden vectors (Phase 1) ────────────────────────────────────────────────
const pubKey = '9a2db2e2e7c0a2f3e4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7';
const passphrase = 'correct horse battery staple';
const saltHex = '9232354e851f7db6627e264442b4b88d';
const pdkHex = 'ce7186deb63fe6d1d6cb6cfd8f5e03b2caa11173a641508e5fd678f30376a469';
const fixedPdkHex = '5d9acc361b2b22172564f6bd9f4e686aaf08a72afa6a840a10f16101fbea6c5b';
const legacyPdkHex = '31f0788529c8e5fd11431454d3b39bc893bab7c769111a30fb74b849e49011bd';
const seed = 'QkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkI=';

void main() {
  late CryptoService crypto;

  // Future API via dynamic dispatch (methods absent until Phase 3).
  String derivePdkSalt(String pubKeyHex) =>
      (crypto as dynamic).derivePdkSalt(pubKeyHex) as String;
  String derivePdkWithSalt(String p, String saltHex, int iters) =>
      (crypto as dynamic).derivePdkWithSalt(p, saltHex, iters) as String;

  setUp(() async {
    crypto = CryptoService();
    await crypto.initialize();
  });

  group('SR-04 Group A — CryptoService.derivePdkSalt', () {
    test('A1: returns 32-char lowercase hex', () {
      final salt = derivePdkSalt(pubKey);
      expect(salt, isA<String>());
      expect(salt, matches(RegExp(r'^[0-9a-f]{32}$')));
    });

    test('A2: deterministic', () {
      expect(derivePdkSalt(pubKey), derivePdkSalt(pubKey));
    });

    test('A4: exactly 16 bytes (32 hex chars)', () {
      expect(derivePdkSalt(pubKey).length, 32);
    });

    test('A5: golden pub key → golden salt', () {
      expect(derivePdkSalt(pubKey), saltHex);
    });

    test('A6a: empty pub key throws', () {
      expect(() => derivePdkSalt(''), throwsA(isA<Exception>()));
    });

    test('A6b: non-hex pub key throws', () {
      expect(() => derivePdkSalt('zz' * 32), throwsA(isA<Exception>()));
    });
  });

  group('SR-04 Group B — CryptoService.derivePdkWithSalt', () {
    test('B1: returns 64-char hex', () {
      final pdk = derivePdkWithSalt(passphrase, saltHex, 600000);
      expect(pdk, isA<String>());
      expect(pdk, matches(RegExp(r'^[0-9a-f]{64}$')));
    });

    test('B3: golden passphrase + salt + 600K → golden PDK', () {
      expect(derivePdkWithSalt(passphrase, saltHex, 600000), pdkHex);
    });

    test('B4: legacy 100K variant → golden legacy PDK', () {
      expect(derivePdkWithSalt(passphrase, saltHex, 100000), legacyPdkHex);
    });

    test('B5: per-user-salt PDK differs from fixed-salt PDK', () {
      final perUser = derivePdkWithSalt(passphrase, saltHex, 600000);
      final fixed = crypto.derivePdk(passphrase, 600000);
      expect(fixed, fixedPdkHex);
      expect(perUser, isNot(fixed));
    });

    test('B6: wrong salt length throws', () {
      expect(() => derivePdkWithSalt(passphrase, '00' * 8, 600000),
          throwsA(isA<Exception>()));
    });

    test('B7: non-hex salt throws', () {
      expect(() => derivePdkWithSalt(passphrase, 'zz' * 16, 600000),
          throwsA(isA<Exception>()));
    });
  });

  group('SR-04 Group E — golden vectors + roundtrip', () {
    test('E6: salt formula = SHA-256(pub key string)[:16]', () {
      // Existing sha256() already hashes the UTF-8 hex string correctly;
      // derivePdkSalt() must reproduce this in Phase 3.
      expect(crypto.sha256(pubKey).substring(0, 32), saltHex);
    });

    test('E3: seed encrypts/decrypts under the per-user PDK (self roundtrip)', () {
      final enc = crypto.encrypt(seed, pdkHex);
      expect(crypto.decrypt(enc, pdkHex), seed);
    });
  });
}
