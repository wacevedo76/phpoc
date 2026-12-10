# SR-01 Auth-Tag Fail-Closed — Test Exploration (Phase 1)

> **Plan:** `docs/design/flaws/SR-01_AUTH_TAG_FALLTHROUGH.md`
> **Spec:** `docs/spec/PHPSPEC.md` §3.5
> **Purpose:** Blueprint of all needed test assertions before writing any test code.
> **Status:** ✅ Complete (all 4 phases: blueprint → RED → GREEN → REFACTOR)
> **Next Phase:** — (done)

## Architecture Overview

PHPOC uses AES-128-CTR + encrypt-then-MAC. The wire format is:

- **Current (authenticated, ≥ 56 bytes):** `salt(16) ‖ nonce(8) ‖ ciphertext ‖ tag(32)`
  - `tag = HMAC-SHA256(integrity_key, nonce ‖ ciphertext)`, `integrity_key = HMAC-SHA256(mk, salt ‖ "-integrity")[:32]`
- **Legacy no-tag (< 56 bytes):** `salt(16) ‖ nonce(8) ‖ ciphertext` (decrypted with a salt-derived key)
- **Legacy Flutter scheme (Rust/Flutter only):** raw `mk[:16]` key, `tag = HMAC-SHA256(mk[:16], salt ‖ nonce ‖ ct)`

There are **three** independent `decrypt()` implementations (Web delegates to Rust via WASM — no separate JS path):

| Client | File | Function | Vulnerable fallthrough |
|--------|------|----------|------------------------|
| Python (CLI + shared) | `security/crypto.py` | `CryptoManager.decrypt()` | `else: ciphertext = data[24:]` |
| Rust (WASM → Web) | `phpoc-crypto-core/src/aes_ctr.rs` | `decrypt()` | `// Path 3: Raw` → `decrypt_inner(&data[24..], …)` |
| Flutter | `phpoc-flutter/lib/core/crypto/crypto_service.dart` | `decrypt()` | "Both auth paths failed — raw fallback" |

**The bug (SR-01):** when the auth tag fails to verify (tampering or wrong key), all three impls fall through to *unauthenticated* decryption of `data[24:]` (treating the 32-byte tag as ciphertext). A tampered ciphertext can therefore return a silently-corrupted plaintext instead of failing — breaking authenticated encryption on every client.

## Fix Contract (what Phase 3 must implement)

For **all three** clients, in the `has_tag` (≥ 56 bytes) branch:

1. Try canonical auth (Python: 1 path; Rust/Flutter: Path 1 canonical **then** Path 2 legacy-Flutter).
2. If **no** auth path verifies → **fail closed** with an explicit auth-tag error. **Do not** fall back to raw `data[24:]` decryption.
3. Keep the `< 56`-byte legacy no-tag path unchanged.
4. Keep the Rust/Flutter legacy-Flutter path (Path 2) unchanged.

Error contract (asserted by tests):

| Client | Error type | Message |
|--------|-----------|---------|
| Python | `ValueError` | `"Auth tag mismatch: ciphertext has been tampered with"` |
| Rust | `CryptoError::AuthTagMismatch` (exists) | `"auth tag mismatch: ciphertext tampered"` |
| Flutter | `CryptoException` (exists) | `"Auth tag mismatch: ciphertext has been tampered with"` |

## Impact Analysis (verified safe — no additional call sites to fix)

- **Python** `domain/ledger/chain.py`: `verify()`/content-hash paths already wrap `decrypt_fn(enc)` in `try/except Exception → return False`.
- **Python** `phpoc_cli/rotate_keys.py`: `_prevalidate_entries_decryptable` wraps `decrypt()` in `try/except`; `_reencrypt_entry_data` only runs after prevalidation passes.
- **Python** `chain.py:_decrypt_or_plain` / `_resolve_json_list`: `try/except Exception` on `decrypt_fn(enc)`.
- **Web**: delegates to Rust/WASM `decrypt()`; the JS layer surfaces thrown `Error`s.
- **Staging `deobfuscate_blob`** (all clients): already fail-closed — **not** affected.

Conclusion: raising on tag mismatch is already tolerated by every read/rekey path (they catch exceptions). No behavioral regression expected beyond the intended removal of the unsafe fallback.

## Test Groups

### Group A: Python — fail closed on tag mismatch — 5 tests
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| A1 | `decrypt(encrypt(m)) == m` | Regression anchor | Guards the happy path so the fix doesn't break valid roundtrips |
| A2 | Flipping a ciphertext byte raises `ValueError` | Tampered ciphertext fails closed | Directly exercises the removed `else: data[24:]` branch |
| A3 | Flipping a byte in the trailing 32-byte tag raises `ValueError` | Tampered auth tag fails closed | Proves tag is actually verified (not just ciphertext length) |
| A4 | Decrypting with a different 32-byte master key raises `ValueError` | Wrong key fails closed | Wrong key ⇒ tag mismatch ⇒ must not silently decrypt |
| A5 | Raised error message contains `"Auth tag mismatch"` | Correct failure mode | Confirms it's an auth failure, not an incidental UTF-8/decode error |

### Group B: Python — legacy no-tag path preserved — 2 tests
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| B1 | Short legacy no-tag ciphertext (`< 56` bytes) still decrypts | Preserve `< 56` legacy format | Spec §3.5 mandates keeping the length-based legacy path |
| B2 | `decrypt(encrypt('')) == ''` | Empty-string roundtrip | Empty plaintext ⇒ 56-byte framed ciphertext with empty ct; verifies tag path with zero-length ct |

### Group C: Rust — fail closed on tag mismatch — 4 tests
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| C1 | `decrypt(encrypt(m)) == m` | Regression anchor | Existing roundtrip must keep passing |
| C2 | Tampered ciphertext → `Err(CryptoError::AuthTagMismatch)` | **Rewrite** `test_tampered_ciphertext_fails` | Old test only passed because raw fallback produced invalid UTF-8; must now assert the *variant*, proving fail-closed |
| C3 | Tampered tag → `Err(CryptoError::AuthTagMismatch)` | New test | Old Path 3 would decrypt `data[24..]` (ct‖tampered-tag); must now fail before decryption |
| C4 | Wrong key → `Err(CryptoError::AuthTagMismatch)` | **Strengthen** `test_decrypt_wrong_key_fails` | Old test asserted only `is_err()`; now assert the specific auth variant |

### Group D: Rust — legacy paths preserved — 2 tests
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| D1 | Legacy short no-tag (`< 56`) decrypts | Preserve Path 4 | Existing `test_legacy_format_compatibility` |
| D2 | Legacy-Flutter scheme (Path 2, `mk[:16]` key + `salt‖nonce‖ct` auth) still decrypts | Regression guard for Path 2 | Fix removes only Path 3; Path 2 must remain for old Flutter data. *(Fixture must be hand-constructed; may be deferred to Phase 2 with a note if the wire format makes it expensive.)* |

### Group E: Flutter — fail closed on tag mismatch — 4 tests
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| E1 | `decrypt(encrypt(m, mk), mk) == m` | Regression anchor | Existing C1 |
| E2 | Wrong key → `CryptoException` with auth message | **Strengthen** C4 | Old C4 asserted generic `Exception`; assert `CryptoException` + message |
| E3 | Tampered ciphertext → `CryptoException` | **Strengthen** C5 | Assert `CryptoException`, not just any `Exception` |
| E4 | Tampered tag (flip byte in last 32 bytes / 64 hex) → `CryptoException` | New test | Proves tag verified before decryption; old fallback would decrypt `data[24:]` |

### Group F: Flutter — legacy preserved + C9 reversal — 2 tests
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| F1 | Legacy short no-tag (`< 56`) decrypts | Preserve `< 56` legacy path | Guards the length-based fallback that stays |
| F2 | Legacy **long** no-tag (`≥ 56`, tag stripped) now **throws** `CryptoException` | **Reverses C9** | The current C9 asserts the unsafe fallback decrypts; per fix contract this must now fail closed |

## Summary

| Group | Client | Tests |
|-------|--------|-------|
| A | Python — fail closed | 5 |
| B | Python — legacy preserved | 2 |
| C | Rust — fail closed | 4 |
| D | Rust — legacy preserved | 2 |
| E | Flutter — fail closed | 4 |
| F | Flutter — legacy + C9 reversal | 2 |
| **Total** | | **19** |

**Key coverage areas:**
1. Fail-closed on tampered ciphertext **and** tampered tag (both vectors).
2. Fail-closed on wrong key (tag mismatch ⇒ error, not silent decrypt).
3. Explicit auth-error type/message asserted (proves auth failure, not incidental decode error).
4. Legacy `< 56` no-tag path preserved on all three clients.
5. Legacy-Flutter (Rust/Flutter Path 2) preserved.
6. C9 (long legacy no-tag fallthrough) explicitly reversed to fail closed.

## Phase 2 Result (RED — confirmed)

11 fail-closed tests written and confirmed **RED**; 8 guard/regression tests confirmed **green** (unchanged behavior).

| Group | Client | RED tests | Guard-green tests | Location |
|-------|--------|-----------|-------------------|----------|
| A | Python | A2, A3, A4, A5 (4) | A1 | `tests/test_sr01_auth_tag_fail_closed.py` |
| B | Python | — | B1, B2 | `tests/test_sr01_auth_tag_fail_closed.py` |
| C | Rust | C2, C3, C4 (3) | C1 | `phpoc-crypto-core/src/aes_ctr.rs` |
| D | Rust | — | D1, D2 | `phpoc-crypto-core/src/aes_ctr.rs` |
| E | Flutter | E2, E3, E4 (3) | E1 | `phpoc-flutter/test/core/crypto/crypto_service_test.dart` |
| F | Flutter | F2 (1) | F1 | `phpoc-flutter/test/core/crypto/crypto_service_test.dart` |

**Run results (Phase 2):**
- Python: `PYTHONPATH=. .venv/bin/python -m pytest tests/test_sr01_auth_tag_fail_closed.py -v` → **4 failed, 3 passed**.
- Rust: `cargo test aes_ctr` → **3 failed, 6 passed**.
- Flutter: `flutter test test/core/crypto/crypto_service_test.dart` → **88 tests, 4 failed** (C4/E2, C5/E3, C9/F2, E4).

All failures are the intended fail-closed assertions (tampered ct/tag + wrong key + long no-tag). Phase 3 must turn the 11 RED into GREEN without regressing the 8 guards.

## Phase 3 Result (GREEN — confirmed)

Minimal fix applied to all three `decrypt()` implementations (the `has_tag` / ≥56-byte branch only):

| Client | File | Change |
|--------|------|--------|
| Python | `security/crypto.py` | `if not compare_digest(expected, stored): raise ValueError("Auth tag mismatch: ciphertext has been tampered with")` |
| Rust | `phpoc-crypto-core/src/aes_ctr.rs` | Path 3 → `return Err(CryptoError::AuthTagMismatch)` |
| Flutter | `phpoc-flutter/lib/core/crypto/crypto_service.dart` | raw fallback → `throw CryptoException('Auth tag mismatch: ciphertext has been tampered with')` |

**Run results (Phase 3):**
- Python SR-01: **7/7 GREEN**; full suite **2766 passed / 2 skipped**.
- Rust: `cargo test` **82 passed** (67 lib + 15 integration).
- Flutter: `flutter test` **2210 passed / 4 skipped**.

Legacy `< 56`-byte no-tag path (Path 4) and legacy-Flutter scheme (Path 2) remain untouched and GREEN.

## Phase 4 Result (REFACTOR — confirmed)

Behavior-preserving improvements to the three `decrypt()` impls:

| Client | Change | Criterion |
|--------|--------|-----------|
| Python | Derive `integrity_key` only inside the `has_tag` branch (was computed unconditionally for the legacy path too) | Clarity |
| Rust | Extract `hmac_sha256_tag()` helper (deduplicates Path 1/Path 2); switch tag compare to constant-time `ring::constant_time::verify_slices_are_equal` (matches Python `hmac.compare_digest` / Flutter `_constantTimeEquals`) | Conciseness + Security |
| Flutter | Extract `_concat()` byte-join helper; replace verbose `Uint8List(..)..setAll(..)` blocks in `encrypt`/`decrypt` | Conciseness + Clarity |

All suites remain GREEN after refactor (Python 2766/2 skip, Rust 82, Flutter 2210/4 skip).

## Deferred / Notes

- **D2 (Rust legacy-Flutter Path 2 fixture)** — requires hand-constructing the legacy-Flutter wire format in Rust tests. ✅ **Implemented in Phase 2** (see `test_legacy_flutter_scheme_decrypts` in `phpoc-crypto-core/src/aes_ctr.rs`); no longer deferred.
- **Cross-client parity** — not a formal test group. The parity requirement for SR-01 is *behavioral* (all three fail closed), not byte-identical; it is verified by each client's own group plus a manual cross-check in Phase 4.
