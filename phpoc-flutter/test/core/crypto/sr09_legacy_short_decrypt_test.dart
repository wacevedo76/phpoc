// SR-09 — Legacy Short-Format Decrypt Key-Disambiguation (Phase 2: RED).
//
// Groups A (core fix determinism) + C (legacy timestamp backward-compat).
// Blueprint: docs/planning/SR09_LEGACY_SHORT_DECRYPT_PHASE1.md
//
// Replaces the "parses as any integer" sniff with a plausible-epoch-timestamp
// shape `^\d{10,13}$`. A 1-byte plaintext can never match the shape, so the
// ~4% F1 flakiness (wrong-key single digit mis-routing) becomes deterministic.
//
// Test vectors are constructed directly with pointycastle + package:crypto,
// mirroring CryptoService._aesCtrProcess (see the blueprint "Construction" note).

import 'dart:convert' show utf8;
import 'dart:typed_data';

import 'package:crypto/crypto.dart' as crypto;
import 'package:flutter_test/flutter_test.dart';
import 'package:phpoc_flutter/core/crypto/crypto_service.dart';
import 'package:pointycastle/export.dart';

/// Valid 64-char hex master key (32 bytes of 0xAB) — matches the rest of the
/// crypto test suite so cross-file vectors remain comparable.
const mkHex = 'abababababababababababababababababababababababababababababababab';

// ── Deterministic vector helpers (mirror CryptoService internals) ──────────

Uint8List _hexToBytes(String hex) {
  final r = Uint8List(hex.length ~/ 2);
  for (var i = 0; i < hex.length; i += 2) {
    r[i ~/ 2] = int.parse(hex.substring(i, i + 2), radix: 16);
  }
  return r;
}

String _bytesToHex(Uint8List bytes) =>
    bytes.map((b) => b.toRadixString(16).padLeft(2, '0')).join();

/// HMAC-SHA256(key, data) truncated to [length] bytes (mirrors `_hmacSha256Truncate`).
Uint8List _hmacSha256Truncate(Uint8List key, Uint8List data, int length) {
  final hmac = crypto.Hmac(crypto.sha256, key);
  final digest = hmac.convert(data);
  return Uint8List.fromList(digest.bytes.take(length).toList());
}

/// AES-128-CTR keystream XOR (mirrors `_aesCtrProcess`, encrypt == decrypt).
Uint8List _aesCtrProcess(List<int> data, Uint8List key, Uint8List nonce) {
  final ctrParams = ParametersWithIV<KeyParameter>(
    KeyParameter(Uint8List.fromList(key)),
    Uint8List.fromList([...nonce, 0, 0, 0, 0, 0, 0, 0, 0]),
  );
  final cipher = CTRStreamCipher(AESEngine())..init(true, ctrParams);
  final output = Uint8List(data.length);
  for (var i = 0; i < data.length; i++) {
    output[i] = cipher.returnByte(data[i]);
  }
  return output;
}

/// Build a short (< 56-byte, no auth tag) ciphertext hex:
/// `salt(16) ‖ nonce(8) ‖ AES-CTR(key, plaintext)`.
///
/// [flutterKey] == true uses the legacy Flutter AES key `mk[:16]`;
/// false uses the canonical HMAC-derived key `HMAC-SHA256(mk, salt)[:16]`.
String _shortCiphertext(
  String plaintext,
  Uint8List salt,
  Uint8List nonce, {
  required bool flutterKey,
}) {
  final mk = _hexToBytes(mkHex);
  final Uint8List key = flutterKey
      ? Uint8List.sublistView(mk, 0, 16)
      : _hmacSha256Truncate(mk, salt, 16);
  final ct = _aesCtrProcess(utf8.encode(plaintext), key, nonce);
  return _bytesToHex(Uint8List.fromList([...salt, ...nonce, ...ct]));
}

/// Fixed deterministic salt (0x00..0x0f) and nonce (0x00..0x07).
Uint8List _fixedSalt() => Uint8List.fromList(List<int>.generate(16, (i) => i));
Uint8List _fixedNonce() => Uint8List.fromList(List<int>.generate(8, (i) => i));

/// Find a deterministic salt/nonce vector where a 1-byte `'x'` plaintext,
/// encrypted under the CANONICAL key, decrypts to a single ASCII digit
/// `'0'`–`'9'` under the legacy `mk[:16]` key. This is the deterministic
/// repro of the old ~4% flakiness (blueprint A2 rationale).
String _findDigitMisrouteVector() {
  final mk = _hexToBytes(mkHex);
  final flutterKey = Uint8List.sublistView(mk, 0, 16);
  final nonce = Uint8List(8); // all-zero nonce
  for (var i = 0; i < 65536; i++) {
    final salt = Uint8List(16);
    salt[14] = (i >> 8) & 0xff;
    salt[15] = i & 0xff;
    final canonicalKey = _hmacSha256Truncate(mk, salt, 16);
    final ct = _aesCtrProcess(utf8.encode('x'), canonicalKey, nonce);
    final wrong = _aesCtrProcess(ct, flutterKey, nonce);
    if (wrong.length == 1 && wrong[0] >= 0x30 && wrong[0] <= 0x39) {
      return _bytesToHex(Uint8List.fromList([...salt, ...nonce, ...ct]));
    }
  }
  throw StateError('no digit-misroute vector found within 65536 salts');
}

void main() {
  late CryptoService service;

  setUp(() async {
    service = CryptoService();
    await service.initialize();
  });

  // ═══════════════════════════════════════════════════════════════
  // Group A: Flutter short-path determinism (core fix) — 8 tests
  // ═══════════════════════════════════════════════════════════════

  group('A: Flutter short-path determinism (SR-09 core fix)', () {
    final salt = _fixedSalt();
    final nonce = _fixedNonce();

    // A1 — canonical-key ciphertext of 1-byte 'x' always returns 'x'
    test('A1: short canonical ciphertext of 1-byte "x" decrypts to "x"', () {
      final ct = _shortCiphertext('x', salt, nonce, flutterKey: false);
      expect(ct.length, lessThan(112)); // < 56 bytes = 112 hex chars
      expect(service.decrypt(ct, mkHex), 'x');
    });

    // A2 — direct repro of the old ~4% failure: wrong key yields an ASCII digit
    test('A2: wrong-key digit misroute still returns "x" (deterministic repro)', () {
      final ct = _findDigitMisrouteVector();
      expect(ct.length, lessThan(112));
      expect(service.decrypt(ct, mkHex), 'x');
    });

    // A3 — single-digit real plaintext must not be misrouted
    test('A3: short canonical ciphertext of "5" decrypts to "5"', () {
      final ct = _shortCiphertext('5', salt, nonce, flutterKey: false);
      expect(service.decrypt(ct, mkHex), '5');
    });

    // A4 — non-numeric multi-byte plaintext routes correctly
    test('A4: short canonical ciphertext of "hello" decrypts to "hello"', () {
      final ct = _shortCiphertext('hello', salt, nonce, flutterKey: false);
      expect(service.decrypt(ct, mkHex), 'hello');
    });

    // A5 — 9-digit numeric is below the timestamp lower bound
    test('A5: short canonical ciphertext of "123456789" decrypts correctly', () {
      final ct = _shortCiphertext('123456789', salt, nonce, flutterKey: false);
      expect(service.decrypt(ct, mkHex), '123456789');
    });

    // A6 — 10-digit numeric (epoch-seconds lower boundary)
    test('A6: short canonical ciphertext of 10 digits decrypts correctly', () {
      final ct = _shortCiphertext('1234567890', salt, nonce, flutterKey: false);
      expect(service.decrypt(ct, mkHex), '1234567890');
    });

    // A7 — 13-digit numeric (epoch-ms upper boundary)
    test('A7: short canonical ciphertext of 13 digits decrypts correctly', () {
      final ct = _shortCiphertext('1234567890123', salt, nonce, flutterKey: false);
      expect(service.decrypt(ct, mkHex), '1234567890123');
    });

    // A8 — 14-digit numeric (above the upper bound)
    test('A8: short canonical ciphertext of 14 digits decrypts correctly', () {
      final ct = _shortCiphertext('12345678901234', salt, nonce, flutterKey: false);
      expect(service.decrypt(ct, mkHex), '12345678901234');
    });
  });

  // ═══════════════════════════════════════════════════════════════
  // Group C: Legacy timestamp backward-compat (mk[:16]-encrypted) — 2 tests
  // ═══════════════════════════════════════════════════════════════

  group('C: Legacy mk[:16] timestamp backward-compat', () {
    final salt = _fixedSalt();
    final nonce = _fixedNonce();

    // C1 — 13-digit epoch-ms timestamp still routes via mk[:16]
    test('C1: mk[:16] short ciphertext of 13-digit epoch-ms decrypts', () {
      const ts = '1714000000000';
      final ct = _shortCiphertext(ts, salt, nonce, flutterKey: true);
      expect(ct.length, lessThan(112));
      expect(service.decrypt(ct, mkHex), ts);
    });

    // C2 — 10-digit epoch-seconds timestamp still routes via mk[:16]
    test('C2: mk[:16] short ciphertext of 10-digit epoch-s decrypts', () {
      const ts = '1714000000';
      final ct = _shortCiphertext(ts, salt, nonce, flutterKey: true);
      expect(ct.length, lessThan(112));
      expect(service.decrypt(ct, mkHex), ts);
    });
  });
}
