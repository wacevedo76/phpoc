import 'dart:convert' show json, utf8;
import 'dart:math';
import 'dart:typed_data';

/// Device cookie creation and validation.
///
/// Port of web src/sync/cookie.js.
///
/// The device cookie is an auth-gate mechanism for staging sync:
/// - Remote cookie: {"device_uuid": "UUID", "device_specifier": "random",
///                  "staging_hash": "64-hex|null", "seq": int}
/// - Local cookie:  {"device_specifier": "same random", "creation_time": epoch_ms,
///                  "last_seen_hash": "64-hex|null", "last_seen_seq": int}
class DeviceCookie {
  static const _cookieKey = 'cookie';

  /// Generate a cryptographically random 16-byte specifier as hex string.
  static String _generateSpecifier() {
    final random = Random.secure();
    final bytes = Uint8List(16);
    for (var i = 0; i < 16; i++) {
      bytes[i] = random.nextInt(256);
    }
    return _bytesToHex(bytes);
  }

  /// Mint a fresh 16-byte specifier (public — ADR-034 P2 mutation path).
  ///
  /// Mutation pushes must stamp a brand-new cookie without going through
  /// [create], which hard-codes a `staging_hash: null` / `seq: 0` baseline.
  static String generateSpecifier() => _generateSpecifier();

  // ── Cookie lifecycle ──────────────────────────────────────────

  /// Create a new device cookie.
  ///
  /// Generates a random device_specifier, persists the local cookie
  /// to [storage], and returns the remote cookie dict for push.
  Future<Map<String, dynamic>?> create(String deviceId, dynamic storage) async {
    try {
      final specifier = DeviceCookie._generateSpecifier();
      final epochMs = DateTime.now().millisecondsSinceEpoch;

      final localCookie = <String, dynamic>{
        'device_specifier': specifier,
        'creation_time': epochMs,
        'last_seen_hash': null,
        'last_seen_seq': 0,
      };

      await storage.set(_cookieKey, localCookie);

      return {
        'device_uuid': deviceId,
        'device_specifier': specifier,
        'staging_hash': null,
        'seq': 0,
      };
    } catch (_) {
      return null;
    }
  }

  // ── Local cookie validation ───────────────────────────────────

  /// Check if a local device cookie exists and its TTL has not expired.
  ///
  /// Returns the local cookie map (device_specifier, creation_time, plus any
  /// extra keys such as last_seen_hash/last_seen_seq) if valid, null if
  /// missing or expired.
  Future<Map<String, dynamic>?> isValidLocally(
    dynamic storage, {
    int ttlMinutes = 30,
  }) async {
    try {
      final localCookie = await storage.get(_cookieKey);
      if (localCookie == null) return null;

      final map = Map<String, dynamic>.from(localCookie as Map);
      final specifier = map['device_specifier'] as String?;
      final createdAt = map['creation_time'] as int?;

      if (specifier == null || specifier.isEmpty || createdAt == null) {
        try {
          await storage.remove(_cookieKey);
        } catch (_) {}
        return null;
      }

      final now = DateTime.now().millisecondsSinceEpoch;
      final elapsedMs = now - createdAt;
      final ttlMs = ttlMinutes * 60 * 1000;

      if (elapsedMs > ttlMs) {
        // Don't destroy cookie here — let caller distinguish
        // "expired" (cookie exists → reauth) from "missing" (no cookie → reconcile).
        return null;
      }

      return map;
    } catch (_) {
      return null;
    }
  }

  // ── Cookie comparison ─────────────────────────────────────────

  /// Compare device_specifier between local and remote cookies.
  bool matches(Map<String, dynamic>? localCookie, Map<String, dynamic>? remoteCookie) {
    final localSpec = (localCookie?['device_specifier'] as String?) ?? '';
    final remoteSpec = (remoteCookie?['device_specifier'] as String?) ?? '';
    return localSpec.isNotEmpty && remoteSpec.isNotEmpty && localSpec == remoteSpec;
  }

  /// Increment base for the next cookie seq (ADR-034 P1).
  int nextSeq(int? lastSeenSeq) {
    if (lastSeenSeq == null) return 1;
    return lastSeenSeq + 1;
  }

  // ── Remote cookie parsing ─────────────────────────────────────

  /// Parse raw bytes from remote into a cookie dict.
  Map<String, dynamic>? parseRemote(Uint8List? rawBytes) {
    if (rawBytes == null || rawBytes.isEmpty) return null;
    try {
      final text = utf8.decode(rawBytes);
      final decoded = json.decode(text);
      if (decoded is Map<String, dynamic>) return decoded;
      return null;
    } catch (_) {
      return null;
    }
  }

  // ── Cleanup ───────────────────────────────────────────────────

  /// Remove the local device cookie from storage.
  Future<void> destroyLocally(dynamic storage) async {
    try {
      await storage.remove(_cookieKey);
    } catch (_) {}
  }

  // ── Helpers ───────────────────────────────────────────────────

  static String _bytesToHex(Uint8List bytes) {
    return bytes.map((b) => b.toRadixString(16).padLeft(2, '0')).join();
  }
}
