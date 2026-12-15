"""SR-09 Legacy Short-Format Decrypt — Phase 2 (RED) Python reference guard (Group E).

Asserts the ``security.crypto.CryptoManager.decrypt()`` short-format reference
behavior from ``docs/planning/SR09_LEGACY_SHORT_DECRYPT_PHASE1.md``.

Python's short path is already canonical-only (no ``mk[:16]`` sniff), so these
are regression guards: they must stay GREEN with no code change, and they
document the intentional residual divergence recorded in the blueprint's Group F.

  * E1 — a ``<56``-byte no-tag ciphertext of ``'x'`` decrypts deterministically.
  * E2 — a ``<56``-byte no-tag non-numeric ciphertext decrypts (no timestamp sniff).
  * E3 — the SR-01 fail-closed contract is not regressed (tampered ``>=56``-byte
    ciphertext still raises ``ValueError``).

Run::

    PYTHONPATH=. python3 -m pytest tests/test_sr09_legacy_short_decrypt.py -v
"""

import unittest

from security.crypto import CryptoManager

MK = bytes([0xAB]) * 32


def _strip_tag(ct: str) -> str:
    """Remove the trailing 32-byte (64 hex-char) auth tag from a full ciphertext."""
    data = bytes.fromhex(ct)
    return data[:-32].hex()


class TestShortFormatReferenceGuard(unittest.TestCase):
    """Group E — Python short path is canonical-only and must not change."""

    def setUp(self):
        self.cm = CryptoManager(MK)

    def test_e1_short_one_byte_plaintext(self):
        """E1: <56-byte no-tag ciphertext of 'x' decrypts to 'x' (no heuristic)."""
        ct = self.cm.encrypt("x")  # salt(16) + nonce(8) + ct(1) + tag(32) = 57 B
        tagless = _strip_tag(ct)   # 25 bytes < 56
        self.assertLess(len(bytes.fromhex(tagless)), 56)
        self.assertEqual(self.cm.decrypt(tagless), "x")

    def test_e2_short_non_numeric_plaintext(self):
        """E2: <56-byte no-tag non-numeric ciphertext decrypts (canonical-only)."""
        ct = self.cm.encrypt("hello")
        tagless = _strip_tag(ct)
        self.assertLess(len(bytes.fromhex(tagless)), 56)
        self.assertEqual(self.cm.decrypt(tagless), "hello")

    def test_e3_tagged_tampered_still_fails_closed(self):
        """E3: tampered >=56-byte ciphertext still raises ValueError (SR-01)."""
        ct = self.cm.encrypt("important data")
        data = bytearray(bytes.fromhex(ct))
        data[24] ^= 0x01  # flip a ciphertext byte (after salt+nonce)
        with self.assertRaisesRegex(ValueError, "Auth tag mismatch"):
            self.cm.decrypt(bytes(data).hex())


if __name__ == "__main__":
    unittest.main()
