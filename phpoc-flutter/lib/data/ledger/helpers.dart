import 'dart:convert';

import 'package:phpoc_flutter/core/crypto/crypto_service.dart';
import 'package:phpoc_flutter/core/utils/hash_utils.dart';
import 'package:phpoc_flutter/core/utils/json_utils.dart';

/// Ledger helper functions — block hash resolution, entry/content hashing.
///
/// Must match Python `domain/ledger/helpers.py` and JS `ledger/utils.js`
/// byte-for-byte for cross-platform compatibility.

/// Return the hash for a block based on its type.
///
/// Resolution order:
///   genesis → block_hash, fallback day_hash (legacy pre-I-17)
///   day → day_hash
///   month_summary → month_hash
///   year_summary → year_hash
///   unknown → ""
String getBlockHash(Map<String, dynamic> block) {
  final type = block['type'] as String?;

  if (type == 'genesis') {
    if (block.containsKey('block_hash')) {
      return block['block_hash'] as String;
    }
    // Legacy fallback: pre-I-17 genesis blocks use day_hash
    if (block.containsKey('day_hash')) {
      return block['day_hash'] as String;
    }
    return '';
  }

  switch (type) {
    case 'day':
      return block['day_hash'] as String? ?? '';
    case 'month_summary':
      return block['month_hash'] as String? ?? '';
    case 'year_summary':
      return block['year_hash'] as String? ?? '';
    default:
      return '';
  }
}

/// Compute a deterministic SHA-256 entry hash from sort_keys+indent=2 JSON.
///
/// Matches Python `helpers.py` `compute_entry_hash`:
///   sha256(json.dumps(data, sort_keys=True, indent=2))
String computeEntryHash(Map<String, dynamic> data) {
  final canon = jsonSortIndent2(data);
  return sha256(canon);
}

/// Verify an entry hash against canonical (indent2) AND legacy formats.
///
/// Tries all four serialization formats in order, matching the
/// Python/JS _verify_entry_hash_flex / 3-way fallback pattern:
///  1. sort+indent2 (canonical: jsonSortIndent2)
///  2. sort+compact with spaces (Python-compatible: jsonSort)
///  3. sort+compact no spaces (JS-compatible: jsonEncodeSortedNoSpaces)
///  4. nosort+indent2 (legacy web: JsonEncoder.withIndent, unsorted keys)
bool verifyEntryHashTwoWay(Map<String, dynamic> data, String expectedHash) {
  // Canonical: sort_keys + indent=2
  if (computeEntryHash(data) == expectedHash) return true;

  // Legacy fallback 1: sorted keys, compact with spaces (Python default)
  final compactJson = jsonSort(data);
  if (sha256(compactJson) == expectedHash) return true;

  // Legacy fallback 2: sorted keys, no-separator-spaces (JS compact)
  final noSpaceJson = jsonEncodeSortedNoSpaces(data);
  if (sha256(noSpaceJson) == expectedHash) return true;

  // Legacy fallback 3: unsorted keys, 2-space indent
  // (pre-entry-hash-consolidation web: JSON.stringify(obj, null, 2))
  final unsortedIndentJson = const JsonEncoder.withIndent('  ').convert(data);
  if (sha256(unsortedIndentJson) == expectedHash) return true;

  return false;
}

/// Encode map as JSON with sorted keys and no separator spaces.
/// Used by both entry hash verification and block seal verification.
String jsonEncodeSortedNoSpaces(Map<String, dynamic> data) {
  final sortedKeys = data.keys.toList()..sort();
  final pairs = <String>[];
  for (final key in sortedKeys) {
    final value = encodeValueNoSpaces(data[key]);
    pairs.add('${jsonEncode(key)}:$value');
  }
  return '{${pairs.join(',')}}';
}

/// Encode a value without separator spaces.
String encodeValueNoSpaces(dynamic value) {
  if (value == null) return 'null';
  if (value is bool) return value ? 'true' : 'false';
  if (value is num) return value.toString();
  if (value is String) return jsonEncode(value);
  if (value is List) {
    final items = value.map((v) => encodeValueNoSpaces(v));
    return '[${items.join(',')}]';
  }
  if (value is Map) {
    final keys = value.keys.toList()..sort();
    final pairs = <String>[];
    for (final k in keys) {
      pairs.add('${jsonEncode(k)}:${encodeValueNoSpaces(value[k])}');
    }
    return '{${pairs.join(',')}}';
  }
  return value.toString();
}

/// Compute the extensible content hash for an entry.
///
/// Skips `content_hash` itself (avoid circular dependency).
/// Algorithm:
/// 1. For each field with `_enc` suffix: KEEP the suffix, decrypt the value
///    (plaintext stays a STRING — never JSON-decoded), matching Python/Web
///    PHPSPEC §5.5/§6.1.
/// 2. Sort lists for deterministic ordering
/// 3. Skip content_hash field
/// 4. SHA-256 of canonical JSON (compact, sort_keys=True)
String computeContentHash(Map<String, dynamic> data, CryptoService crypto) {
  final canonical = _buildCanonicalMap(data, (ciphertext) {
    return crypto.decryptWithCachedKey(ciphertext);
  }, keepEncSuffix: true);

  // Remove content_hash to avoid circular dependency
  canonical.remove('content_hash');

  final jsonStr = jsonSort(canonical);
  return sha256(jsonStr);
}

/// Verify the content hash using an extensible multi-algorithm approach.
///
/// Accepts, in order:
///   1. Canonical — KEEP the `_enc` suffix on decrypted fields (plaintext as
///      a STRING), compact `jsonSort`. This is what Flutter's
///      `computeContentHash` and Python/Web emit today (PHPSPEC §5.5/§6.1).
///   2. Legacy v0.4.0+ Flutter — STRIP the `_enc` suffix, compact `jsonSort`.
///   3. Legacy indent=2 — STRIP the `_enc` suffix, `jsonSortIndent2`.
///
/// [decryptFn] decrypts a ciphertext string and returns plaintext.
bool verifyContentHash(
  Map<String, dynamic> data,
  String expectedHash, {
  required String Function(String) decryptFn,
}) {
  // 1. Canonical: KEEP `_enc` suffix (matches Flutter `computeContentHash`
  //    and Python/Web §5.5/§6.1), compact jsonSort.
  final keptSuffix = _buildCanonicalMap(data, decryptFn, keepEncSuffix: true);
  keptSuffix.remove('content_hash');
  if (sha256(jsonSort(keptSuffix)) == expectedHash) return true;

  // 2. Legacy v0.4.0+ Flutter: STRIP `_enc` suffix, compact jsonSort.
  final stripped = _buildCanonicalMap(data, decryptFn);
  stripped.remove('content_hash');
  final strippedJson = jsonSort(stripped);
  if (sha256(strippedJson) == expectedHash) return true;

  // 3. Legacy indent=2 fallback (stripped form).
  if (sha256(jsonSortIndent2(stripped)) == expectedHash) return true;

  return false;
}

/// Build the canonical map for content hashing.
///
/// Decrypts `_enc`-suffixed fields (plaintext stays a STRING — never
/// `json.decode`d, so JSON-shaped plaintext like `"{}"` serializes verbatim)
/// and sorts list values for deterministic ordering.
///
/// When [keepEncSuffix] is true the `_enc` suffix is RETAINED on decrypted
/// field keys — the canonical form (PHPSPEC §5.5/§6.1, emitted by Flutter's
/// `computeContentHash` and Python/Web). When false the suffix is STRIPPED —
/// the legacy v0.4.0+ Flutter form.
Map<String, dynamic> _buildCanonicalMap(
  Map<String, dynamic> data,
  String Function(String) decryptFn, {
  bool keepEncSuffix = false,
}) {
  final canonical = <String, dynamic>{};

  for (final entry in data.entries) {
    var key = entry.key;
    var value = entry.value;

    if (key.endsWith('_enc')) {
      if (!keepEncSuffix) {
        key = key.substring(0, key.length - 4);
      }
      if (value is String && value.isNotEmpty) {
        try {
          final decrypted = decryptFn(value);
          // Canonical cross-client behavior: keep the decrypted plaintext as
          // a STRING (JSON-encoding it verbatim), matching Python
          // `_verify_content_hash` / migrator `_compute_content_hash` and Web
          // `_verifyContentHash`. Do NOT jsonDecode (that would turn `"{}"` into
          // an empty map and change the canonical JSON bytes → a divergent
          // content_hash, failing cross-client verification on a migrated
          // ledger). Sort lists afterward so list fields hash deterministically.
          value = decrypted;
        } catch (_) {
          // Decryption failed — keep raw value
        }
      }
    }

    if (value is List) {
      value = _sortListValues(value);
    }

    canonical[key] = value;
  }

  return canonical;
}

/// Sort a list's values for deterministic hashing.
List<dynamic> _sortListValues(List<dynamic> list) {
  final sorted = List<dynamic>.from(list);
  try {
    sorted.sort((a, b) => a.toString().compareTo(b.toString()));
  } catch (_) {
    // If sorting fails, return unsorted
  }
  return sorted;
}

/// Compare two dotted version strings (e.g., "0.4.0" vs "0.3.0").
/// Returns <0 if a < b, 0 if equal, >0 if a > b.
int compareVersions(String a, String b) {
  final aParts = a.split('.').map(int.parse).toList();
  final bParts = b.split('.').map(int.parse).toList();
  for (var i = 0; i < aParts.length && i < bParts.length; i++) {
    final cmp = aParts[i].compareTo(bParts[i]);
    if (cmp != 0) return cmp;
  }
  return aParts.length.compareTo(bParts.length);
}

/// Convert epoch milliseconds to YYYY-MM-DD UTC date string.
String epochToDate(int epochMs) {
  final dt = DateTime.fromMillisecondsSinceEpoch(epochMs, isUtc: true);
  return '${dt.year}-${dt.month.toString().padLeft(2, '0')}-${dt.day.toString().padLeft(2, '0')}';
}

/// Convert a UTF-8 secret string to its lowercase hex representation.
/// Returns null if [secret] is null.
String? secretToHex(String? secret) {
  if (secret == null) return null;
  return secret.codeUnits
      .map((b) => b.toRadixString(16).padLeft(2, '0'))
      .join();
}

/// Inverse of [secretToHex]: decode a lowercase hex string back to the raw
/// byte string (each byte becomes a code unit 0–255). Throws [FormatException]
/// on a non-hex or odd-length input.
String hexToSecret(String hex) {
  if (hex.length.isOdd) {
    throw FormatException('hex string must have even length', hex);
  }
  return String.fromCharCodes([
    for (var i = 0; i < hex.length; i += 2)
      int.parse(hex.substring(i, i + 2), radix: 16),
  ]);
}

/// Normalize tags to match Python `_normalize_tags`
/// (`domain/staging/local_cache.py`) and Web `_normalizeTags`
/// (`phpoc-web/src/sync/local_cache.js`) byte-for-byte:
/// lowercase → strip → dedup (case-insensitive) → remove empties → sort.
List<String> normalizeTags(dynamic tags) {
  if (tags is! List) return const <String>[];
  final seen = <String>{};
  final result = <String>[];
  for (final t in tags) {
    final clean = t.toString().trim().toLowerCase();
    if (clean.isNotEmpty && seen.add(clean)) {
      result.add(clean);
    }
  }
  result.sort();
  return result;
}
