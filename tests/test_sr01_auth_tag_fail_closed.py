"""SR-01 Auth-Tag Fail-Closed — Phase 2 (RED) tests (Groups A + B).

Asserts the ``security.crypto.CryptoManager.decrypt()`` fail-closed contract from
``docs/planning/SR01_AUTH_TAG_FAIL_CLOSED_PHASE1.md``:

  * Group A (fail closed): tampered ciphertext / tag / wrong key must raise
    ``ValueError("Auth tag mismatch: ciphertext has been tampered with")``.
  * Group B (legacy preserved): the ``< 56``-byte no-tag path and empty-string
    roundtrip must keep working.

Run::

    PYTHONPATH=. python3 -m pytest tests/test_sr01_auth_tag_fail_closed.py -v
"""

import unittest

from security.crypto import CryptoManager

AUTH_TAG_MISMATCH = "Auth tag mismatch"

MK = bytes([0xAB]) * 32
WRONG_MK = bytes([0xCD]) * 32


def _flip_byte(data: bytes, index: int) -> bytes:
    """Return ``data`` with the byte at ``index`` toggled (bit 0 flipped)."""
    b = bytearray(data)
    b[index] ^= 0x01
    return bytes(b)


class TestDecryptFailClosed(unittest.TestCase):
    """Group A — ``decrypt()`` must fail closed on any auth-tag mismatch."""

    def setUp(self):
        self.cm = CryptoManager(MK)

    def test_a1_roundtrip(self):
        """A1: decrypt(encrypt(m)) == m (regression anchor)."""
        m = "hello, authenticated encryption"
        self.assertEqual(self.cm.decrypt(self.cm.encrypt(m)), m)

    def test_a2_tampered_ciphertext_raises(self):
        """A2: flipping a ciphertext byte raises ValueError (fail closed)."""
        plaintext = "tamper the ciphertext body"
        ct = self.cm.encrypt(plaintext)
        data = bytes.fromhex(ct)
        # Wire: salt(16) + nonce(8) + ciphertext + tag(32); flip ciphertext byte 0.
        self.assertEqual(len(data), 16 + 8 + len(plaintext) + 32)
        tampered = _flip_byte(data, 24).hex()
        with self.assertRaisesRegex(ValueError, AUTH_TAG_MISMATCH):
            self.cm.decrypt(tampered)

    def test_a3_tampered_tag_raises(self):
        """A3: flipping a byte in the trailing 32-byte tag raises ValueError."""
        ct = self.cm.encrypt("tamper the auth tag")
        data = bytes.fromhex(ct)
        tampered = _flip_byte(data, len(data) - 1).hex()  # inside the tag
        with self.assertRaisesRegex(ValueError, AUTH_TAG_MISMATCH):
            self.cm.decrypt(tampered)

    def test_a4_wrong_key_raises(self):
        """A4: decrypting with a different 32-byte MK raises ValueError."""
        ct = self.cm.encrypt("wrong master key must fail closed")
        wrong = CryptoManager(WRONG_MK)
        with self.assertRaisesRegex(ValueError, AUTH_TAG_MISMATCH):
            wrong.decrypt(ct)

    def test_a5_error_message_names_auth_tag(self):
        """A5: the raised error is an auth failure, not an incidental decode error."""
        ct = self.cm.encrypt("message check")
        data = bytes.fromhex(ct)
        tampered = _flip_byte(data, 24).hex()
        try:
            self.cm.decrypt(tampered)
        except ValueError as e:
            self.assertIn(AUTH_TAG_MISMATCH, str(e))
        else:
            self.fail("expected ValueError on tampered ciphertext")


class TestDecryptLegacyPreserved(unittest.TestCase):
    """Group B — the ``< 56``-byte legacy no-tag path is preserved."""

    def setUp(self):
        self.cm = CryptoManager(MK)

    def test_b1_short_legacy_no_tag_decrypts(self):
        """B1: short legacy no-tag ciphertext (< 56 bytes) still decrypts."""
        ct = self.cm.encrypt("x")  # 16+8+1+32 = 57 bytes
        data = bytes.fromhex(ct)
        tagless = data[:-32]  # strip tag → 25 bytes < 56
        self.assertLess(len(tagless), 56)
        self.assertEqual(self.cm.decrypt(tagless.hex()), "x")

    def test_b2_empty_string_roundtrip(self):
        """B2: decrypt(encrypt('')) == '' (zero-length ct through the tag path)."""
        self.assertEqual(self.cm.decrypt(self.cm.encrypt("")), "")


if __name__ == "__main__":
    unittest.main()
