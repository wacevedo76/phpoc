# SR-09 — Legacy Short-Format Decrypt Key-Disambiguation Heuristic Is Non-Deterministic

> **Status:** 🔴 OPEN (unresolved)
> **Severity:** 🟡 Medium
> **Category:** `crypto` · `compat` · `legacy`
> **Confirmed:** 2026-12-10 (discovered during SR-01 Phase 4 remediation)
> **Source:** Flutter full-suite run — `crypto_service_test.dart` F1 flaked once in the SR-01 Phase 4 verification.

## Summary

The legacy short-format (`< 56`-byte, no auth tag) `decrypt()` path in Rust and
Flutter disambiguates between two candidate AES keys by **sniffing the plaintext**:
it decrypts with the legacy Flutter key (`mk[:16]`) first, and if the result
`parse`s as an integer (an epoch timestamp) it accepts it; otherwise it falls back
to the canonical HMAC-derived key. For a 1-byte plaintext, ~3.9% of the time the
wrong-key garbage happens to decode to a single ASCII digit (`'0'`–`'9'`), so the
integer parse succeeds and the function returns the **wrong** plaintext instead of
falling through to the correct key.

This makes `flutter test` non-deterministic (F1 in `crypto_service_test.dart` has a
~4% failure rate) and can silently return a wrong plaintext for short legacy
ciphertexts.

## What breaks

- **Flaky CI:** `phpoc-flutter` `crypto_service_test.dart` F1 (legacy short no-tag
  roundtrip of `'x'`) fails ~4% of full-suite runs with no code change.
- **Silent wrong plaintext:** a legacy short-format ciphertext whose real plaintext
  is a single non-digit character can occasionally be returned as a wrong 1-byte
  digit.
- **Cross-client divergence:** Python's short-format path uses the canonical key
  deterministically (no heuristic); Rust and Flutter try `mk[:16]` first. The three
  clients can therefore decrypt the same legacy short ciphertext differently.

## Where documented

- `phpoc-flutter/lib/core/crypto/crypto_service.dart` — `decrypt()` Path 3:
  `int.parse(result)` as the key-disambiguation gate.
- `phpoc-crypto-core/src/aes_ctr.rs` — `decrypt()` Path 4:
  `result.parse::<i64>().is_ok()`.
- `security/crypto.py` — short path uses canonical key only (reference behavior).
- `phpoc-flutter/test/core/crypto/crypto_service_test.dart` — F1 (flaky).

## Failure probability

Wrong-key decryption of a 1-byte ciphertext yields a byte `G` uniform over 0–255.
`utf8.decode([G])` throws for `G ≥ 0x80`; among the 128 valid ASCII values,
`int.parse` succeeds only for `'0'`–`'9'` (10 values). Failure probability =
**10 / 256 ≈ 3.9%**.

## Required to fix

Make the disambiguation deterministic. Options:

1. **Minimal:** require a *plausible* epoch timestamp (e.g. ≥ 10 digits, or a
   `^\d{10,13}$` shape) instead of "any integer". A 1-byte string can never match,
   so F1 becomes deterministic while legacy timestamp data still routes correctly.
2. **Align with Python:** drop the content sniff and use the canonical key
   deterministically for short format, matching `security/crypto.py`. Larger
   decision — changes how ancient Flutter-legacy short data (`mk[:16]`-encrypted)
   is read, so needs its own blueprint + cross-client parity tests.

Add a deterministic regression test for the F1 shape (1-byte plaintext, tagless
short ciphertext) in both Flutter and Rust.

## Estimated effort

Low — one heuristic in Rust + Flutter, plus a deterministic regression test.

## Dependencies

- None (independent). Distinct from SR-01 (tagged-path fail-closed, now fixed).

## Exploration log

_(to be filled during remediation)_

## Resolution

_(to be filled when resolved)_
