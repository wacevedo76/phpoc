# SR-09 — Legacy Short-Format Decrypt Key-Disambiguation Heuristic Is Non-Deterministic

> **Status:** 🟢 FIXED (4-phase TDD complete — Option 1)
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

- **2026-12-16 (Phase 4, 4-phase TDD — REFACTOR):** Dart Path 3 exception-for-control-flow removed — extracted `_tryDecryptShort` (returns `String?`, `null` on non-UTF-8 wrong-key garbage) so the timestamp gate reads as a plain conditional instead of a `throw`/`catch (_)`. Rust Path 4 left as-is (already idiomatic `if let Ok` + predicate). Full suites re-verified GREEN (Flutter crypto 221, Rust 99).
- **2026-12-16 (Phase 3, 4-phase TDD — GREEN):** Option 1 implemented and wired in.
  - Rust `aes_ctr.rs` Path 4: `result.parse::<i64>().is_ok()` → `is_plausible_epoch_timestamp(&result)` (new private fn, `^\d{10,13}$`).
  - Dart `crypto_service.dart` Path 3: `int.parse(result)` → `_isPlausibleEpochTimestamp(result)` (new private helper) + `throw` to route to the canonical fallback.
  - Python `security/crypto.py`: unchanged (canonical-only short path, reference).
  - All 30 assertions GREEN: Rust 17 (B1–B8/C3–C4/D1–D7), Flutter 10 (A1–A8/C1–C2), Python 3 (E1–E3). The formerly-flaky F1 (`crypto_service_test.dart`) is now deterministic.
  Next: Phase 4 (REFACTOR).
- **2026-12-16 (Phase 2, 4-phase TDD — RED):** 30 tests written across three clients.
  - Flutter `phpoc-flutter/test/core/crypto/sr09_legacy_short_decrypt_test.dart` (A1–A8, C1–C2): **A2 RED** — wrong-key digit misroute returns `'1'` instead of `'x'` (deterministic repro of the ~4% flakiness, found via bounded salt scan); A1/A3–A8 + C1/C2 GREEN as guards (legacy `mk[:16]` timestamp routing preserved).
  - Rust `phpoc-crypto-core/src/aes_ctr.rs` `#[cfg(test)]` (B1–B8, C3–C4, D1–D7): **RED at compile level** — 7× `cannot find function is_plausible_epoch_timestamp` (D1–D7); B2 (mirror of A2) will fail at assertion level once the predicate compiles.
  - Python `tests/test_sr09_legacy_short_decrypt.py` (E1–E3): **GREEN** — canonical-only short path already deterministic (no change).
  Next: Phase 3 (GREEN).
- **2026-12-16 (Phase 1, 4-phase TDD):** Decision = **Option 1 (minimal)** — replace
  the "parses as any integer" sniff with a plausible-epoch-timestamp shape
  (`^\d{10,13}$`) in Rust `aes_ctr.rs` Path 4 and Flutter `crypto_service.dart` Path 3.
  Blueprint: `docs/planning/SR09_LEGACY_SHORT_DECRYPT_PHASE1.md` (30 assertions, groups
  A–F). Rationale: a 1-byte plaintext can never match the shape (kills the ~4% F1
  flakiness); legacy `mk[:16]`-encrypted timestamps (10–13 digits) still route
  correctly; and the old heuristic already failed on non-timestamp `mk[:16]` short
  data, so Option 1 loses no working path. **Option 2 (align with Python — canonical-only
  for short) deferred** as a larger cross-client-parity decision (it would remove the
  ability to read ancient `mk[:16]` timestamps).

## Resolution

**Fixed (2026-12-16, 4-phase TDD).** The `parse::<i64>().is_ok()` (Rust Path 4) and
`int.parse(result)` (Dart Path 3) content-sniff was replaced with a
plausible-epoch-timestamp shape `^\d{10,13}$` (`is_plausible_epoch_timestamp` /
`_isPlausibleEpochTimestamp`). A 1-byte plaintext can never match the shape, so the
~3.9% wrong-key digit mis-route is eliminated and F1 is deterministic. Legacy
`mk[:16]`-encrypted timestamps (10–13 digits) still route correctly (Group C). Python
`security/crypto.py` was already canonical-only and is unchanged (intentional residual
divergence — Option 2, aligning with Python, remains deferred as a larger cross-client
parity decision).
