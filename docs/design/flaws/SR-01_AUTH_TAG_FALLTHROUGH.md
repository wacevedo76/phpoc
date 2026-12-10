# SR-01 — Auth-Tag Failure Falls Through to Unauthenticated Decryption

> **Status:** 🟢 FIXED (resolved 2026-12-10, 4-phase TDD: `docs/planning/SR01_AUTH_TAG_FAIL_CLOSED_PHASE1.md`)
> **Severity:** 🔴 Critical
> **Category:** `crypto` · `auth-bypass`
> **Confirmed:** 2026-11-16 (source-level review against codebase)
> **Source:** External LLM security/compatibility review, independently confirmed

## Summary

All three active `decrypt()` implementations treat a **failed authentication-tag
check as a possible legacy, untagged ciphertext** and fall through to decrypting
the trailing bytes without any authentication. An attacker who flips a single
ciphertext byte gets an unauthenticated (tampered) plaintext back instead of an
auth failure.

## What breaks

Encrypt-then-MAC is rendered ineffective at the field-decryption layer: tampered
ciphertext is silently decrypted and returned. This directly contradicts the
protocol promise of authenticated encryption and `docs/spec/PHPSPEC.md` §3.5,
which mandates `raise ValueError("Auth tag mismatch …")` and "verify auth tag
BEFORE decrypting."

The Rust test `test_tampered_ciphertext_fails` gives **false confidence**: it only
passes because the raw fallback happens to yield invalid UTF-8 for that specific
bit flip, not because authentication is enforced.

Note: the blob-obfuscation paths (`phpoc-crypto-core/src/blob.rs::deobfuscate_blob`
and Flutter `deobfuscateBlob`) **do** fail closed. This vulnerability is specific
to the entry-field `decrypt()` path.

## Where documented

- `security/crypto.py` — `CryptoManager.decrypt()`: on tag mismatch executes
  `else: ciphertext = data[24:]` ("could be old format… try old format instead").
- `phpoc-crypto-core/src/aes_ctr.rs` — `decrypt()`: after canonical (Path 1) and
  Flutter-legacy (Path 2) both fail, Path 3 `// Raw (treat tag as ciphertext)`
  calls `decrypt_inner(&data[24..], …)`.
- `phpoc-flutter/lib/core/crypto/crypto_service.dart` — `decrypt()`: the
  "Both auth paths failed — Python-compatible old/no-tag fallback (treat the
  trailing 32 bytes as ciphertext…)" branch.
- `docs/spec/PHPSPEC.md` §3.5 — spec requires raising on tag mismatch (violated).

## Required to fix

- Make `decrypt()` fail closed on tag mismatch: raise / return an error rather
  than reinterpreting the tag bytes as ciphertext.
- Restrict the "legacy no-tag" path to genuinely untagged ciphertext detected by
  **length** (e.g. `< 56` bytes, per PHPSPEC §9.2), not by tag-mismatch.
- Rewrite `test_tampered_ciphertext_fails` so it asserts the auth failure
  directly (not an incidental UTF-8 decode error).

## Estimated effort

Low–Medium — touches one decrypt path in each of Python, Rust, and Flutter, plus
their tamper tests. Must be synchronized across all three to preserve parity.

## Dependencies

- None (blocks nothing). This is the highest-priority fix — it undermines the
  core authenticated-encryption guarantee on every client.

## Exploration log

Remediated via 4-phase TDD (2026-12-10):

- **Phase 1** — blueprint of 19 assertions (11 fail-closed + 8 legacy/roundtrip guards) across Python/Rust/Flutter.
- **Phase 2 (RED)** — 11 fail-closed tests confirmed failing; 8 guard tests stayed green.
- **Phase 3 (GREEN)** — minimal fix: the `has_tag` / ≥56-byte branch now fails closed (raise/`Err`/throw) instead of reinterpreting the tag bytes as ciphertext. Legacy `<56`-byte no-tag path (Path 4) and legacy-Flutter scheme (Path 2) untouched.
- **Phase 4 (REFACTOR)** — Python derives `integrity_key` only in the tagged branch; Rust extracted `hmac_sha256_tag` + constant-time compare via `ring::constant_time`; Flutter extracted a `_concat` byte-join helper.

## Resolution

Fixed. All three `decrypt()` implementations now fail closed on auth-tag mismatch:

- `security/crypto.py` — raises `ValueError("Auth tag mismatch: ciphertext has been tampered with")`.
- `phpoc-crypto-core/src/aes_ctr.rs` — returns `Err(CryptoError::AuthTagMismatch)`.
- `phpoc-flutter/lib/core/crypto/crypto_service.dart` — throws `CryptoException('Auth tag mismatch: …')`.

The legacy no-tag path is now length-gated (`< 56` bytes) only, per PHPSPEC §9.2. Tamper tests assert the auth failure directly (not incidental UTF-8 decode). Full suites green: Python 2766/2 skip, Rust 82, Flutter 2210/4 skip.
