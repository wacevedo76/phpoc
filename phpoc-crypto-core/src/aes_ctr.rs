//! AES-128-CTR encryption/decryption with encrypt-then-MAC auth tags.
//!
//! Implements PHPSPEC §3 (Encryption Scheme):
//! - AES-128-CTR mode (stream cipher, encryption = decryption)
//! - Per-operation key derivation (different salt → different AES key)
//! - Encrypt-then-MAC: HMAC-SHA256 over (nonce || ciphertext)
//! - Wire format: salt(16) + nonce(8) + ciphertext + tag(32) → hex

use aes::cipher::{KeyIvInit, StreamCipher};
use ctr::Ctr64BE;
use ring::hmac;

use crate::key_derivation::derive_encryption_keys;
use crate::random::random_bytes;
use crate::{CryptoError, Result};

/// AES-128-CTR cipher type (AES-128, 64-bit big-endian counter).
///
/// The IV is 16 bytes: `nonce(8) || starting_counter(8)` where
/// starting_counter is `0x0000000000000000` (PHPSPEC §3.2.1).
type Aes128Ctr = Ctr64BE<aes::Aes128>;

/// Build a 16-byte AES-CTR IV from an 8-byte nonce.
///
/// Per PHPSPEC §3.2.1:
/// `Counter block (16 bytes) = nonce(8) || counter(8)`
/// Counter starts at 0 (big-endian u64).
fn build_ctr_iv(nonce: &[u8; 8]) -> [u8; 16] {
    let mut iv = [0u8; 16];
    iv[..8].copy_from_slice(nonce);
    // iv[8..16] is already zero = counter starts at 0
    iv
}

/// Encrypt a plaintext string to a hex-encoded ciphertext string.
///
/// Per PHPSPEC §3.4:
/// 1. Generate random salt (16 bytes) and nonce (8 bytes)
/// 2. Derive encryption key: `HMAC(MK, salt)[:16]`
/// 3. Derive integrity key: `HMAC(MK, salt || "-integrity")`
/// 4. AES-CTR encrypt plaintext bytes
/// 5. HMAC-SHA256 over (nonce || ciphertext) → auth tag (32 bytes)
/// 6. Assemble: salt(16) + nonce(8) + ciphertext + tag(32) → hex string
///
/// # Arguments
/// * `plaintext` - Text to encrypt.
/// * `master_key` - 32-byte Master Key.
///
/// # Returns
/// Hex-encoded ciphertext string.
pub fn encrypt(plaintext: &str, master_key: &[u8; 32]) -> String {
    let salt: [u8; 16] = random_bytes(16).try_into().expect("16 bytes");
    let nonce: [u8; 8] = random_bytes(8).try_into().expect("8 bytes");
    let (enc_key, integrity_key) = derive_encryption_keys(master_key, &salt);

    // AES-CTR encrypt
    let plaintext_bytes = plaintext.as_bytes();
    let mut ciphertext = plaintext_bytes.to_vec();
    let iv = build_ctr_iv(&nonce);
    let mut cipher = Aes128Ctr::new(&enc_key.into(), &iv.into());
    cipher.apply_keystream(&mut ciphertext);

    // Encrypt-then-MAC: auth tag over (nonce || ciphertext)
    let mut auth_data = nonce.to_vec();
    auth_data.extend_from_slice(&ciphertext);
    let signing_key = hmac::Key::new(hmac::HMAC_SHA256, &integrity_key);
    let tag = hmac::sign(&signing_key, &auth_data);
    let tag_bytes = tag.as_ref();

    // Assemble: salt(16) + nonce(8) + ciphertext + tag(32)
    let mut output = salt.to_vec();
    output.extend_from_slice(&nonce);
    output.extend_from_slice(&ciphertext);
    output.extend_from_slice(tag_bytes);

    hex::encode(&output)
}

/// Decrypt a hex-encoded ciphertext back to plaintext.
///
/// Per PHPSPEC §3.5:
/// 1. Parse hex → bytes: salt(16) + nonce(8) + ciphertext [+ tag(32)]
/// 2. Verify auth tag BEFORE decryption (when present)
/// 3. AES-CTR decrypt
///
/// Supports both current format (with auth tag, len >= 56)
/// and legacy format (without auth tag, len < 56).
///
/// When the canonical PHPSPEC scheme (HMAC-derived keys) fails, falls back
/// to Flutter/Dart scheme: aesKey = MK[:16], HMAC(aesKey, salt‖nonce‖ct).
///
/// # Arguments
/// * `hex_data` - Hex-encoded ciphertext.
/// * `master_key` - 32-byte Master Key.
///
/// # Returns
/// Decrypted plaintext string.
pub fn decrypt(hex_data: &str, master_key: &[u8; 32]) -> Result<String> {
    let data = hex::decode(hex_data)
        .map_err(|e| CryptoError::InvalidHexData(e.to_string()))?;

    if data.len() < 24 {
        return Err(CryptoError::DecryptionFailed(
            "data too short: need at least 24 bytes (salt + nonce)".into(),
        ));
    }

    let salt: [u8; 16] = data[..16].try_into().unwrap();
    let nonce: [u8; 8] = data[16..24].try_into().unwrap();
    let flutter_aes_key: [u8; 16] = master_key[..16].try_into().unwrap();
    let (enc_key, integrity_key) = derive_encryption_keys(master_key, &salt);

    // Detect format: full (with tag ≥ 56 bytes) vs short (no tag)
    let has_tag = data.len() >= 56;

    if has_tag {
        let ciphertext = &data[24..data.len() - 32];
        let stored_tag = &data[data.len() - 32..];

        // ── Path 1: Canonical PHPSPEC (HMAC-derived sub-keys) ──
        let mut auth_data = nonce.to_vec();
        auth_data.extend_from_slice(ciphertext);
        if ring::constant_time::verify_slices_are_equal(
            &hmac_sha256_tag(&integrity_key, &auth_data),
            stored_tag,
        )
        .is_ok()
        {
            return decrypt_inner(ciphertext, &enc_key, &nonce);
        }

        // ── Path 2: Legacy Flutter (raw mk[:16], salt‖nonce‖ct auth) ──
        let mut flutter_auth_data = salt.to_vec();
        flutter_auth_data.extend_from_slice(&nonce);
        flutter_auth_data.extend_from_slice(ciphertext);
        if ring::constant_time::verify_slices_are_equal(
            &hmac_sha256_tag(&flutter_aes_key, &flutter_auth_data),
            stored_tag,
        )
        .is_ok()
        {
            return decrypt_inner(ciphertext, &flutter_aes_key, &nonce);
        }

        // ── Path 3: Fail closed (SR-01) — no raw fallback ──
        // A tag mismatch on a ≥56-byte framed ciphertext means tampering or a
        // wrong key. Decrypting data[24..] unauthenticated would return
        // silently-corrupted plaintext, so we fail closed instead.
        return Err(CryptoError::AuthTagMismatch);
    } else {
        // ── Path 4: Short format (no auth tag) ──
        let ciphertext = &data[24..];

        // Try Flutter mk[:16] key first
        if let Ok(result) = decrypt_inner(ciphertext, &flutter_aes_key, &nonce) {
            // Validate: should look like a plausible epoch timestamp (SR-09).
            // `^\d{10,13}$` — a 1-byte plaintext can never match, so the old
            // `parse::<i64>()` mis-route (~3.9% of 1-byte plaintexts) is gone.
            if is_plausible_epoch_timestamp(&result) {
                return Ok(result);
            }
        }

        // Fall back to canonical HMAC-derived key
        decrypt_inner(ciphertext, &enc_key, &nonce)
    }
}

/// Compute an HMAC-SHA256 auth tag (32 bytes) over `data`, keyed by `key`.
fn hmac_sha256_tag(key: &[u8], data: &[u8]) -> [u8; 32] {
    let signing_key = hmac::Key::new(hmac::HMAC_SHA256, key);
    let tag = hmac::sign(&signing_key, data);
    let mut out = [0u8; 32];
    out.copy_from_slice(tag.as_ref());
    out
}

/// Predicate: does `s` look like a plausible Unix epoch timestamp?
///
/// Matches `^\d{10,13}$` — 10 to 13 ASCII decimal digits (epoch seconds
/// through epoch milliseconds). A 1-byte plaintext can never match, which
/// makes the legacy short-format key-disambiguation deterministic (SR-09).
fn is_plausible_epoch_timestamp(s: &str) -> bool {
    let len = s.len();
    (10..=13).contains(&len) && s.bytes().all(|b| b.is_ascii_digit())
}

/// Internal: AES-CTR decrypt raw bytes with given key and nonce.
fn decrypt_inner(ciphertext: &[u8], enc_key: &[u8; 16], nonce: &[u8; 8]) -> Result<String> {
    let mut result = ciphertext.to_vec();
    let iv = build_ctr_iv(nonce);
    let mut cipher = Aes128Ctr::new(enc_key.into(), &iv.into());
    cipher.apply_keystream(&mut result);

    String::from_utf8(result)
        .map_err(|e| CryptoError::DecryptionFailed(format!("invalid UTF-8: {}", e)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_encrypt_decrypt_roundtrip() {
        let mk = [0xABu8; 32];
        let plaintext = "Hello, PHPOC!";

        let ciphertext = encrypt(plaintext, &mk);
        assert_ne!(ciphertext, plaintext);

        let decrypted = decrypt(&ciphertext, &mk).unwrap();
        assert_eq!(decrypted, plaintext);
    }

    #[test]
    fn test_encrypt_different_each_time() {
        let mk = [0xABu8; 32];
        let plaintext = "Same plaintext";

        let c1 = encrypt(plaintext, &mk);
        let c2 = encrypt(plaintext, &mk);

        // Semantic security: same plaintext → different ciphertexts
        assert_ne!(c1, c2);
    }

    #[test]
    fn test_encrypt_different_keys_different_output() {
        let mk1 = [0xABu8; 32];
        let mk2 = [0xCDu8; 32];
        let plaintext = "Test";

        let c1 = encrypt(plaintext, &mk1);
        let c2 = encrypt(plaintext, &mk2);

        assert_ne!(c1, c2);
    }

    #[test]
    fn test_encrypt_with_unicode() {
        let mk = [0xABu8; 32];
        let plaintext = "日本語 Español 🔐";

        let ciphertext = encrypt(plaintext, &mk);
        let decrypted = decrypt(&ciphertext, &mk).unwrap();
        assert_eq!(decrypted, plaintext);
    }

    #[test]
    fn test_decrypt_wrong_key_fails() {
        let mk1 = [0xABu8; 32];
        let mk2 = [0xCDu8; 32];
        let plaintext = "Secret data";

        let ciphertext = encrypt(plaintext, &mk1);
        let result = decrypt(&ciphertext, &mk2);

        // Wrong key must fail closed with the auth-tag variant (SR-01 C4).
        assert!(matches!(result, Err(CryptoError::AuthTagMismatch)));
    }

    #[test]
    fn test_tampered_ciphertext_fails() {
        let mk = [0xABu8; 32];
        let plaintext = "Don't tamper with me";

        let ciphertext = encrypt(plaintext, &mk);
        let mut bytes = hex::decode(&ciphertext).unwrap();

        // Flip a bit in the ciphertext (last byte before tag).
        let last_data_byte = bytes.len() - 33;
        bytes[last_data_byte] ^= 0x01;

        let tampered = hex::encode(&bytes);
        let result = decrypt(&tampered, &mk);

        // Must fail closed with the auth-tag variant (SR-01 C2), not silently
        // decrypt via the old raw fallback.
        assert!(matches!(result, Err(CryptoError::AuthTagMismatch)));
    }

    #[test]
    fn test_tampered_tag_fails() {
        let mk = [0xABu8; 32];
        let plaintext = "Tag tampering test";

        let ciphertext = encrypt(plaintext, &mk);
        let mut bytes = hex::decode(&ciphertext).unwrap();

        // Flip a bit inside the trailing 32-byte auth tag.
        let n = bytes.len();
        bytes[n - 1] ^= 0x01;

        let tampered = hex::encode(&bytes);
        let result = decrypt(&tampered, &mk);

        // Must fail closed with the auth-tag variant (SR-01 C3).
        assert!(matches!(result, Err(CryptoError::AuthTagMismatch)));
    }

    #[test]
    fn test_legacy_format_compatibility() {
        let mk = [0xABu8; 32];

        // Build legacy format: salt(16) + nonce(8) + ciphertext (no tag)
        let salt: [u8; 16] = random_bytes(16).try_into().unwrap();
        let nonce: [u8; 8] = random_bytes(8).try_into().unwrap();
        let plaintext = b"legacy data";

        let (enc_key, _integrity_key) = derive_encryption_keys(&mk, &salt);
        let mut ct = plaintext.to_vec();
        let iv = build_ctr_iv(&nonce);
        let mut cipher = Aes128Ctr::new(&enc_key.into(), &iv.into());
        cipher.apply_keystream(&mut ct);

        // Assemble WITHOUT auth tag (legacy format)
        let mut legacy = salt.to_vec();
        legacy.extend_from_slice(&nonce);
        legacy.extend_from_slice(&ct);
        let legacy_hex = hex::encode(&legacy);

        let result = decrypt(&legacy_hex, &mk).unwrap();
        assert_eq!(result, "legacy data");
    }

    #[test]
    fn test_legacy_flutter_scheme_decrypts() {
        // SR-01 D2: the legacy-Flutter path (Path 2) must survive the fix.
        // Wire: aesKey = mk[:16]; tag = HMAC-SHA256(mk[:16], salt || nonce || ct).
        let mk = [0xABu8; 32];
        let salt: [u8; 16] = random_bytes(16).try_into().unwrap();
        let nonce: [u8; 8] = random_bytes(8).try_into().unwrap();
        let plaintext = b"legacy flutter data";

        let flutter_aes_key: [u8; 16] = mk[..16].try_into().unwrap();
        let mut ct = plaintext.to_vec();
        let iv = build_ctr_iv(&nonce);
        let mut cipher = Aes128Ctr::new(&flutter_aes_key.into(), &iv.into());
        cipher.apply_keystream(&mut ct);

        let mut auth_data = salt.to_vec();
        auth_data.extend_from_slice(&nonce);
        auth_data.extend_from_slice(&ct);
        let signing_key = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, &flutter_aes_key);
        let tag = ring::hmac::sign(&signing_key, &auth_data);

        let mut wire = salt.to_vec();
        wire.extend_from_slice(&nonce);
        wire.extend_from_slice(&ct);
        wire.extend_from_slice(tag.as_ref());

        let result = decrypt(&hex::encode(&wire), &mk).unwrap();
        assert_eq!(result, "legacy flutter data");
    }

    // ── SR-09: legacy short-format decrypt key-disambiguation ──
    // Blueprint: docs/planning/SR09_LEGACY_SHORT_DECRYPT_PHASE1.md
    // Replaces the `parse::<i64>().is_ok()` sniff with a plausible-epoch-
    // timestamp shape (`^\d{10,13}$`), making the 1-byte-plaintext path
    // deterministic and preserving legacy mk[:16] timestamp routing.

    /// Build a short (<56-byte, no auth tag) ciphertext hex: salt ‖ nonce ‖ ct.
    fn sr09_short_ciphertext(
        plaintext: &[u8],
        mk: &[u8; 32],
        salt: &[u8; 16],
        nonce: &[u8; 8],
        flutter_key: bool,
    ) -> String {
        let key: [u8; 16] = if flutter_key {
            mk[..16].try_into().unwrap()
        } else {
            derive_encryption_keys(mk, salt).0
        };
        let mut ct = plaintext.to_vec();
        let iv = build_ctr_iv(nonce);
        let mut cipher = Aes128Ctr::new(&key.into(), &iv.into());
        cipher.apply_keystream(&mut ct);

        let mut out = salt.to_vec();
        out.extend_from_slice(nonce);
        out.extend_from_slice(&ct);
        hex::encode(&out)
    }

    /// Deterministically find a salt where a 1-byte `b"x"` plaintext encrypted
    /// under the canonical key decrypts to an ASCII digit (`'0'`–`'9'`) under
    /// the legacy `mk[:16]` key. This is the deterministic repro of the old
    /// ~4% flakiness (blueprint B2).
    fn sr09_digit_misroute_vector(mk: &[u8; 32]) -> String {
        let flutter_key: [u8; 16] = mk[..16].try_into().unwrap();
        let nonce = [0u8; 8];
        for i in 0..65536u32 {
            let mut salt = [0u8; 16];
            salt[14] = (i >> 8) as u8;
            salt[15] = i as u8;
            let enc_key = derive_encryption_keys(mk, &salt).0;

            let mut ct = vec![b'x'];
            let iv = build_ctr_iv(&nonce);
            let mut cipher = Aes128Ctr::new(&enc_key.into(), &iv.into());
            cipher.apply_keystream(&mut ct);

            let mut wrong = ct.clone();
            let iv = build_ctr_iv(&nonce);
            let mut wcipher = Aes128Ctr::new(&flutter_key.into(), &iv.into());
            wcipher.apply_keystream(&mut wrong);

            if (0x30..=0x39).contains(&wrong[0]) {
                let mut out = salt.to_vec();
                out.extend_from_slice(&nonce);
                out.extend_from_slice(&ct);
                return hex::encode(&out);
            }
        }
        panic!("no digit-misroute vector found within 65536 salts");
    }

    // ── Group B: short-path determinism (core fix) — 8 tests ──

    #[test]
    fn test_sr09_b1_short_canonical_1byte_x() {
        let mk = [0xABu8; 32];
        let salt: [u8; 16] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
        let nonce: [u8; 8] = [0, 1, 2, 3, 4, 5, 6, 7];
        let ct = sr09_short_ciphertext(b"x", &mk, &salt, &nonce, false);
        assert!(ct.len() < 112); // < 56 bytes
        assert_eq!(decrypt(&ct, &mk).unwrap(), "x");
    }

    #[test]
    fn test_sr09_b2_wrong_key_digit_misroute_deterministic() {
        let mk = [0xABu8; 32];
        let ct = sr09_digit_misroute_vector(&mk);
        assert!(ct.len() < 112);
        assert_eq!(decrypt(&ct, &mk).unwrap(), "x");
    }

    #[test]
    fn test_sr09_b3_short_canonical_single_digit_5() {
        let mk = [0xABu8; 32];
        let salt: [u8; 16] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
        let nonce: [u8; 8] = [0, 1, 2, 3, 4, 5, 6, 7];
        let ct = sr09_short_ciphertext(b"5", &mk, &salt, &nonce, false);
        assert_eq!(decrypt(&ct, &mk).unwrap(), "5");
    }

    #[test]
    fn test_sr09_b4_short_canonical_hello() {
        let mk = [0xABu8; 32];
        let salt: [u8; 16] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
        let nonce: [u8; 8] = [0, 1, 2, 3, 4, 5, 6, 7];
        let ct = sr09_short_ciphertext(b"hello", &mk, &salt, &nonce, false);
        assert_eq!(decrypt(&ct, &mk).unwrap(), "hello");
    }

    #[test]
    fn test_sr09_b5_short_canonical_9_digits() {
        let mk = [0xABu8; 32];
        let salt: [u8; 16] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
        let nonce: [u8; 8] = [0, 1, 2, 3, 4, 5, 6, 7];
        let ct = sr09_short_ciphertext(b"123456789", &mk, &salt, &nonce, false);
        assert_eq!(decrypt(&ct, &mk).unwrap(), "123456789");
    }

    #[test]
    fn test_sr09_b6_short_canonical_10_digits() {
        let mk = [0xABu8; 32];
        let salt: [u8; 16] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
        let nonce: [u8; 8] = [0, 1, 2, 3, 4, 5, 6, 7];
        let ct = sr09_short_ciphertext(b"1234567890", &mk, &salt, &nonce, false);
        assert_eq!(decrypt(&ct, &mk).unwrap(), "1234567890");
    }

    #[test]
    fn test_sr09_b7_short_canonical_13_digits() {
        let mk = [0xABu8; 32];
        let salt: [u8; 16] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
        let nonce: [u8; 8] = [0, 1, 2, 3, 4, 5, 6, 7];
        let ct = sr09_short_ciphertext(b"1234567890123", &mk, &salt, &nonce, false);
        assert_eq!(decrypt(&ct, &mk).unwrap(), "1234567890123");
    }

    #[test]
    fn test_sr09_b8_short_canonical_14_digits() {
        let mk = [0xABu8; 32];
        let salt: [u8; 16] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
        let nonce: [u8; 8] = [0, 1, 2, 3, 4, 5, 6, 7];
        let ct = sr09_short_ciphertext(b"12345678901234", &mk, &salt, &nonce, false);
        assert_eq!(decrypt(&ct, &mk).unwrap(), "12345678901234");
    }

    // ── Group C: legacy mk[:16] timestamp backward-compat — 2 tests ──

    #[test]
    fn test_sr09_c3_mk16_13digit_epoch_ms() {
        let mk = [0xABu8; 32];
        let salt: [u8; 16] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
        let nonce: [u8; 8] = [0, 1, 2, 3, 4, 5, 6, 7];
        let ct = sr09_short_ciphertext(b"1714000000000", &mk, &salt, &nonce, true);
        assert!(ct.len() < 112);
        assert_eq!(decrypt(&ct, &mk).unwrap(), "1714000000000");
    }

    #[test]
    fn test_sr09_c4_mk16_10digit_epoch_s() {
        let mk = [0xABu8; 32];
        let salt: [u8; 16] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
        let nonce: [u8; 8] = [0, 1, 2, 3, 4, 5, 6, 7];
        let ct = sr09_short_ciphertext(b"1714000000", &mk, &salt, &nonce, true);
        assert!(ct.len() < 112);
        assert_eq!(decrypt(&ct, &mk).unwrap(), "1714000000");
    }

    // ── Group D: predicate unit tests (direct) — 7 tests ──
    // `is_plausible_epoch_timestamp` is added in Phase 3 (GREEN).

    #[test]
    fn test_sr09_d1_predicate_13digit_ms() {
        assert!(is_plausible_epoch_timestamp("1714000000000"));
    }

    #[test]
    fn test_sr09_d2_predicate_10digit_s() {
        assert!(is_plausible_epoch_timestamp("1714000000"));
    }

    #[test]
    fn test_sr09_d3_predicate_single_digit() {
        assert!(!is_plausible_epoch_timestamp("5"));
    }

    #[test]
    fn test_sr09_d4_predicate_9_digits() {
        assert!(!is_plausible_epoch_timestamp("123456789"));
    }

    #[test]
    fn test_sr09_d5_predicate_14_digits() {
        assert!(!is_plausible_epoch_timestamp("12345678901234"));
    }

    #[test]
    fn test_sr09_d6_predicate_non_numeric() {
        assert!(!is_plausible_epoch_timestamp("hello"));
    }

    #[test]
    fn test_sr09_d7_predicate_mixed_digit_alpha() {
        assert!(!is_plausible_epoch_timestamp("12345678901a"));
    }
}
