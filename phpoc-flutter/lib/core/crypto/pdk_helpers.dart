import 'dart:convert';

import 'crypto_service.dart';

/// pdk_helpers.dart — Shared per-user-salt PDK helpers (SR-04 Group D).
///
/// Flutter mirror of Web `phpoc-web/src/crypto/pdk.js`. Consolidates the
/// "candidate PDK" + "identity pub key from genesis" logic so the three
/// runtime call sites (AuthService, OnboardingService, RekeyService) derive
/// the canonical per-user-salt PDK when an identity pub key is available and
/// fall back to the legacy fixed "session-salt" PDK otherwise (D8 backward
/// compatibility for pre-migration ledgers).
///
/// All helpers are pure (no I/O).

/// Extract the identity public key from a genesis block map (SR-04 per-user
/// salt).
///
/// The key is nested under `identity.identity_pub_key` in the canonical wire
/// format (PHPSPEC §4). A top-level `identity_pub_key` (legacy alt shape) is
/// also accepted as a defensive read.
///
/// Returns a non-empty identity pub key string, or null.
String? identityPubKeyFromGenesisMap(Map<String, dynamic> genesis) {
  final identity = genesis['identity'];
  if (identity is Map) {
    final nested = identity['identity_pub_key'];
    if (nested is String && nested.isNotEmpty) return nested;
  }
  final topLevel = genesis['identity_pub_key'];
  if (topLevel is String && topLevel.isNotEmpty) return topLevel;
  return null;
}

/// Extract the identity public key from a raw genesis `data_enc` payload
/// (base64-encoded JSON), returning null on any decode/parse failure.
///
/// Centralizes the base64→utf8→JSON decode that every SR-04 read path
/// (AuthService, OnboardingService, RekeyService) otherwise repeats.
String? identityPubKeyFromGenesisDataEnc(String dataEnc) {
  try {
    final decoded = utf8.decode(base64.decode(dataEnc));
    final map = json.decode(decoded) as Map<String, dynamic>;
    return identityPubKeyFromGenesisMap(map);
  } catch (_) {
    return null;
  }
}

/// Candidate PDKs to try, in order: per-user salt (SR-04 canonical) first,
/// then the legacy fixed "session-salt" PDK for pre-migration ledgers.
///
/// A malformed [identityPubKey] (or a missing per-user-salt primitive) is
/// swallowed and falls through to the fixed-salt candidate, mirroring Web.
List<String> candidatePdks(
  CryptoService crypto,
  String passphrase,
  int iterations,
  String? identityPubKey,
) {
  final out = <String>[];
  if (identityPubKey != null && identityPubKey.isNotEmpty) {
    try {
      final salt = crypto.derivePdkSalt(identityPubKey);
      out.add(crypto.derivePdkWithSalt(passphrase, salt, iterations));
    } catch (_) {
      // Malformed pub key — fall through to the fixed salt.
    }
  }
  try {
    out.add(crypto.derivePdk(passphrase, iterations));
  } catch (_) {
    // No candidate available.
  }
  return out;
}

/// Preferred PDK for writing a new seed envelope: the per-user-salt PDK when
/// available, otherwise the legacy fixed-salt PDK.
///
/// Returns null only when no candidate could be derived at all.
String? preferredPdk(
  CryptoService crypto,
  String passphrase,
  int iterations,
  String? identityPubKey,
) {
  final candidates = candidatePdks(
    crypto,
    passphrase,
    iterations,
    identityPubKey,
  );
  return candidates.isEmpty ? null : candidates.first;
}
