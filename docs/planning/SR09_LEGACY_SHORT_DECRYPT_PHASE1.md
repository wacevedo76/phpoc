# SR-09 — Legacy Short-Format Decrypt Key-Disambiguation (Phase 1)

> **Plan:** `docs/design/flaws/SR-09_LEGACY_SHORT_DECRYPT_HEURISTIC.md` (🟡 Medium, `crypto` · `compat` · `legacy`)
> **Purpose:** Blueprint of all needed test assertions before writing any test code.
> **Status:** ✅ Phase 1 (test exploration) · ✅ Phase 2 (RED) · ✅ Phase 3 (GREEN) · ✅ Phase 4 (REFACTOR) — **4-phase TDD COMPLETE**
> **Next Phase:** — (complete)

## Problem (restated)

The legacy short-format (`< 56`-byte, no auth tag) `decrypt()` path in Rust and
Flutter disambiguates between two candidate AES keys by **sniffing the plaintext**:
decrypt with the legacy Flutter key (`mk[:16]`) first, and if the result parses as
an integer (an epoch timestamp) accept it; otherwise fall back to the canonical
HMAC-derived key. For a 1-byte plaintext, ~3.9% of the time the wrong-key garbage
decodes to a single ASCII digit (`'0'`–`'9'`), so `int.parse` / `parse::<i64>()`
succeeds and the function returns the **wrong** plaintext.

This makes `flutter test` non-deterministic (`crypto_service_test.dart` F1 has a
~4% failure rate) and can silently return a wrong plaintext for short legacy
ciphertexts. Python's short path uses the canonical key only (no heuristic).

## Required fix (decision — Option 1: minimal, deterministic shape)

**Replace "parses as any integer" with "looks like a plausible epoch timestamp":**
`^\d{10,13}$` (10–13 ASCII decimal digits = epoch seconds through epoch
milliseconds).

- A 1-byte plaintext can never match → F1 becomes deterministic.
- Legacy Flutter `mk[:16]`-encrypted **timestamp** data still routes correctly
  (timestamps are 10–13 digits).
- Zero backward-compat regression: the old heuristic *already* failed on
  non-timestamp `mk[:16]` short data (its `int.parse` gate rejected it and fell
  through to the canonical key), so Option 1 only removes the flaky mis-routing,
  never removes a working path.

**Option 2 (align with Python: drop the sniff, canonical-only for short) is
deferred** — it would *remove* the ability to read ancient `mk[:16]`-encrypted
timestamps, which is a real regression risk. Recorded as a larger, separate
decision (cross-client parity), not in scope for this low-effort fix.

## Architecture Overview

| Module | Role | Change |
|--------|------|--------|
| `phpoc-crypto-core/src/aes_ctr.rs` | `decrypt()` Path 4 — `result.parse::<i64>().is_ok()` gate | replace with `is_plausible_epoch_timestamp(&result)` (new private fn) |
| `phpoc-flutter/lib/core/crypto/crypto_service.dart` | `decrypt()` Path 3 — `int.parse(result)` gate | replace with `_isPlausibleEpochTimestamp(result)` (new private helper) + throw to route to the canonical fallback |
| `security/crypto.py` | short path already canonical-only | **no change** (reference behavior) |
| `phpoc-flutter/test/core/crypto/sr09_legacy_short_decrypt_test.dart` | **NEW** — Flutter tests | add |
| `phpoc-crypto-core/src/aes_ctr.rs` `#[cfg(test)]` | **NEW** — Rust unit tests | add |

### Predicate (shared shape)

```
is_plausible_epoch_timestamp(s):
    len(s) in 10..=13  AND  all chars are ASCII digits '0'..'9'
```

### Short-path control flow after fix (both clients)

```
decrypt short (no tag):
    try mk[:16] AES-CTR decrypt → result
        if utf8(result) ok AND is_plausible_epoch_timestamp(result) → return result
    fall through → canonical HMAC-derived key decrypt → return
```

## Test Groups

### Group A: Flutter short-path determinism (core fix) — 8 tests
Test file: `phpoc-flutter/test/core/crypto/sr09_legacy_short_decrypt_test.dart`

| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| A1 | `decrypt()` of a `<56`-byte canonical-key ciphertext of 1-byte plaintext `'x'` returns `'x'` | The F1 regression, now deterministic | A 1-byte result can never match `^\d{10,13}$`, so it always falls through to the canonical key |
| A2 | A short canonical-key ciphertext of `'x'` whose **mk[:16] wrong-key decryption is an ASCII digit** still returns `'x'` | Directly exercises the former ~4% failure | Constructed with a chosen salt/nonce so the wrong key yields `'0'`–`'9'`; the old code would return the digit |
| A3 | Short canonical-key ciphertext of real plaintext `'5'` (1 digit) decrypts to `'5'` | Single-digit real plaintext must not be misrouted | Proves the 1-char shape never satisfies the timestamp gate, even when the real plaintext is numeric |
| A4 | Short canonical-key ciphertext of multi-byte non-numeric `'hello'` decrypts to `'hello'` | Non-numeric plaintext routes correctly | mk[:16] garbage is non-numeric → gate rejects → canonical |
| A5 | Short canonical-key ciphertext of 9-digit numeric `'123456789'` decrypts correctly | Numeric-but-too-short is not a timestamp | Below the 10-digit lower bound; gate must reject |
| A6 | Short canonical-key ciphertext of 10-digit numeric plaintext decrypts correctly | Lower boundary (epoch seconds) | Real plaintext is 10 digits; wrong-key garbage still won't match the shape, so canonical wins |
| A7 | Short canonical-key ciphertext of 13-digit numeric plaintext decrypts correctly | Upper boundary (epoch ms) | 13 digits is a valid shape, but canonical-key data decrypts via the canonical fallback |
| A8 | Short canonical-key ciphertext of 14-digit numeric plaintext decrypts correctly | Above the upper bound | 14 digits is not a plausible epoch → gate rejects → canonical |

### Group B: Rust short-path determinism (core fix) — 8 tests
Test file: `phpoc-crypto-core/src/aes_ctr.rs` `#[cfg(test)] mod tests`

| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| B1 | `decrypt()` of a `<56`-byte canonical-key ciphertext of 1-byte `'x'` returns `'x'` | Rust mirror of A1 | Same determinism guarantee |
| B2 | Short canonical-key ciphertext of `'x'` whose mk[:16] wrong-key decryption is an ASCII digit returns `'x'` | Rust mirror of A2 | Bounded deterministic scan over salt finds a digit-yielding vector |
| B3 | Short canonical-key ciphertext of `'5'` (1 digit) decrypts to `'5'` | Rust mirror of A3 | Single-digit numeric plaintext not misrouted |
| B4 | Short canonical-key ciphertext of `'hello'` decrypts to `'hello'` | Rust mirror of A4 | Non-numeric gate rejection |
| B5 | Short canonical-key ciphertext of `'123456789'` (9 digits) decrypts correctly | Rust mirror of A5 | Below lower bound |
| B6 | Short canonical-key ciphertext of 10-digit numeric plaintext decrypts correctly | Rust mirror of A6 | Lower boundary |
| B7 | Short canonical-key ciphertext of 13-digit numeric plaintext decrypts correctly | Rust mirror of A7 | Upper boundary |
| B8 | Short canonical-key ciphertext of 14-digit numeric plaintext decrypts correctly | Rust mirror of A8 | Above upper bound |

### Group C: Legacy timestamp backward-compat (`mk[:16]`-encrypted) — 4 tests

| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| C1 (Flutter) | Short **mk[:16]**-encrypted ciphertext of a 13-digit epoch-ms timestamp (e.g. `'1714000000000'`) decrypts to that timestamp | Preserve the legacy Flutter timestamp read path | mk[:16] decrypt succeeds AND matches `^\d{10,13}$` → returned |
| C2 (Flutter) | Short **mk[:16]**-encrypted ciphertext of a 10-digit epoch-seconds timestamp decrypts to that timestamp | Preserve 10-digit legacy timestamps | 10 digits is a valid shape |
| C3 (Rust) | Short **mk[:16]**-encrypted ciphertext of a 13-digit epoch-ms timestamp decrypts to that timestamp | Rust mirror of C1 | Same legacy path |
| C4 (Rust) | Short **mk[:16]**-encrypted ciphertext of a 10-digit epoch-seconds timestamp decrypts to that timestamp | Rust mirror of C2 | Same legacy path |

> Construction: assemble `salt(16) ‖ nonce(8) ‖ AES-CTR(mk[:16], timestamp)` with
> **no** auth tag (total < 56 bytes). Rust uses the crate's `build_ctr_iv` +
> `Aes128Ctr`; Flutter uses pointycastle directly (mirrors `_aesCtrProcess`).

### Group D: Rust predicate unit tests (direct) — 7 tests
Test file: `phpoc-crypto-core/src/aes_ctr.rs` `#[cfg(test)] mod tests`

| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| D1 | `is_plausible_epoch_timestamp("1714000000000")` → `true` | 13-digit epoch-ms accepted | Canonical timestamp shape |
| D2 | `is_plausible_epoch_timestamp("1714000000")` → `true` | 10-digit epoch-seconds accepted | Lower bound inclusive |
| D3 | `is_plausible_epoch_timestamp("5")` → `false` | Single digit rejected | The exact flaky case |
| D4 | `is_plausible_epoch_timestamp("123456789")` → `false` | 9 digits rejected | Below lower bound |
| D5 | `is_plausible_epoch_timestamp("12345678901234")` → `false` | 14 digits rejected | Above upper bound |
| D6 | `is_plausible_epoch_timestamp("hello")` → `false` | Non-numeric rejected | Non-digit chars |
| D7 | `is_plausible_epoch_timestamp("12345678901a")` → `false` | Mixed digit/alpha rejected | Any non-digit char invalidates |

> Dart's `_isPlausibleEpochTimestamp` is exercised indirectly through Groups A/C
> (private helper; not separately unit-tested to avoid widening the public API).

### Group E: Python reference guard (no change) — 3 tests
Test file: existing `tests/test_sr01_auth_tag_fail_closed.py` (extend) or a new
`tests/test_sr09_legacy_short_decrypt.py`

| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| E1 | `CryptoManager.decrypt()` of a `<56`-byte no-tag ciphertext of `'x'` returns `'x'` (canonical key, no heuristic) | Guard the reference short path | Python already deterministic; ensure no accidental change |
| E2 | `CryptoManager.decrypt()` of a `<56`-byte no-tag non-numeric ciphertext returns the plaintext | Canonical-only short path handles non-timestamps | Documents the intentional divergence (Python has no mk[:16] short sniff) |
| E3 | `CryptoManager.decrypt()` of a `≥56`-byte tampered ciphertext still raises `ValueError` (SR-01 fail-closed) | No regression to the tagged path | SR-01 contract must remain intact |

### Group F: Cross-client parity note (documentation only, no tests)

| ID | Note | Purpose |
|----|------|---------|
| F1 | Python short path is canonical-only; Rust/Flutter retain the `mk[:16]` timestamp heuristic (now deterministic) | Records the intentional residual divergence under Option 1; resolving it = Option 2 (deferred, larger decision) |

## Coverage Summary

- **Total assertions: 30** (A 8 · B 8 · C 4 · D 7 · E 3) + 1 doc note (F1)
- **Clients touched:** Flutter (`crypto_service.dart`), Rust (`aes_ctr.rs`)
- **Reference unchanged:** Python (`security/crypto.py`)
- **Flakiness removed:** F1 (`crypto_service_test.dart`) becomes deterministic
  for both the Flutter pure-Dart and Rust/WASM paths

## Verification commands

- Rust: `cd phpoc-crypto-core && cargo test`
- Flutter: `cd phpoc-flutter && flutter test test/core/crypto/sr09_legacy_short_decrypt_test.dart`
- Python: `python3 -m pytest tests/test_sr01_auth_tag_fail_closed.py tests/test_sr09_legacy_short_decrypt.py -q`
