"""SR-04 PDK Salt Divergence — Phase 2 (RED) tests (Python side).

Asserts the per-user-salt contract from
``docs/planning/SR04_PDK_SALT_DIVERGENCE_PHASE1.md`` for the Python client.

Python is the **reference** implementation for the per-user salt:
``salt = SHA-256(identity_pub_key_hex.encode())[:16]`` and
``PDK = PBKDF2-HMAC-SHA256(passphrase, salt, 600_000, 32)``. Most of these
tests therefore lock that behavior so Web/Flutter must converge on it; the
one Python-side gap is A6 (non-hex pub keys are not rejected — they currently
hash silently to a wrong salt), which is RED until Phase 3 adds validation.

Run::

    PYTHONPATH=. python3 -m pytest tests/test_sr04_pdk_salt_divergence.py -v
"""

import json
import unittest

from security.auth import (
    derive_pdk_salt,
    get_pdk_salt_from_genesis,
)
from security.recovery import RecoveryManager

# ── Golden vectors (Phase 1) ────────────────────────────────────────────────
PUB_KEY = "9a2db2e2e7c0a2f3e4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7"
PASSPHRASE = "correct horse battery staple"

SALT_HEX = "9232354e851f7db6627e264442b4b88d"          # SHA-256(pub_key)[:16]
PDK_HEX = "ce7186deb63fe6d1d6cb6cfd8f5e03b2caa11173a641508e5fd678f30376a469"
FIXED_PDK_HEX = "5d9acc361b2b22172564f6bd9f4e686aaf08a72afa6a840a10f16101fbea6c5b"
LEGACY_PDK_HEX = "31f0788529c8e5fd11431454d3b39bc893bab7c769111a30fb74b849e49011bd"

SEED = "QkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkI="  # 32×0x42


class TestDerivePdkSalt(unittest.TestCase):
    """Group A — ``derive_pdk_salt`` per-user salt primitive."""

    def test_a1_returns_32_char_lowercase_hex(self):
        """A1: derive_pdk_salt(pub_key) → 32-char lowercase hex (16 bytes)."""
        salt = derive_pdk_salt(PUB_KEY)
        self.assertIsInstance(salt, bytes)
        self.assertEqual(len(salt), 16)
        self.assertEqual(salt.hex(), salt.hex().lower())

    def test_a2_deterministic(self):
        """A2: same pub key → byte-identical salt."""
        self.assertEqual(derive_pdk_salt(PUB_KEY), derive_pdk_salt(PUB_KEY))

    def test_a3_distinct_pub_keys_distinct_salts(self):
        """A3: different pub keys → different salts."""
        other = "0" * 64
        self.assertNotEqual(derive_pdk_salt(PUB_KEY), derive_pdk_salt(other))

    def test_a4_salt_is_exactly_16_bytes(self):
        """A4: salt is exactly 16 bytes (32 hex chars)."""
        self.assertEqual(len(derive_pdk_salt(PUB_KEY)), 16)
        self.assertEqual(len(derive_pdk_salt(PUB_KEY).hex()), 32)

    def test_a5_golden_vector(self):
        """A5: golden pub key → golden salt."""
        self.assertEqual(derive_pdk_salt(PUB_KEY).hex(), SALT_HEX)

    def test_a6_empty_raises_valueerror(self):
        """A6a: empty/None pub key raises ValueError."""
        with self.assertRaises(ValueError):
            derive_pdk_salt("")
        with self.assertRaises(ValueError):
            derive_pdk_salt(None)

    def test_a6_non_hex_raises_valueerror(self):
        """A6b: non-hex pub key raises ValueError (RED until Phase 3)."""
        with self.assertRaises(ValueError):
            derive_pdk_salt("zz" * 32)
        with self.assertRaises(ValueError):
            derive_pdk_salt("not-a-hex-string")


class TestPdkDerivation(unittest.TestCase):
    """Group B — per-user PDK derivation (Python reference via _derive_pbkdf2)."""

    def test_b3_golden_pdk(self):
        """B3: golden passphrase + salt + 600K → golden PDK."""
        pdk = hashlib_pbkdf2(PASSPHRASE, bytes.fromhex(SALT_HEX), 600000)
        self.assertEqual(pdk.hex(), PDK_HEX)

    def test_b4_legacy_100k(self):
        """B4: legacy 100K-iteration variant matches the golden legacy PDK."""
        pdk = hashlib_pbkdf2(PASSPHRASE, bytes.fromhex(SALT_HEX), 100000)
        self.assertEqual(pdk.hex(), LEGACY_PDK_HEX)

    def test_b5_per_user_differs_from_fixed_salt(self):
        """B5: per-user-salt PDK != fixed-salt PDK."""
        per_user = hashlib_pbkdf2(PASSPHRASE, bytes.fromhex(SALT_HEX), 600000)
        fixed = hashlib_pbkdf2(PASSPHRASE, b"session-salt", 600000)
        self.assertEqual(fixed.hex(), FIXED_PDK_HEX)
        self.assertNotEqual(per_user.hex(), fixed.hex())


def hashlib_pbkdf2(passphrase, salt, iterations):
    import hashlib

    return hashlib.pbkdf2_hmac("sha256", passphrase.encode(), salt, iterations, 32)


class TestGetPdkSaltFromGenesis(unittest.TestCase):
    """``get_pdk_salt_from_genesis`` reads the pub key and falls back correctly."""

    def _write_ledger(self, tmp_path, genesis):
        p = tmp_path / "ledger.json"
        p.write_text(json.dumps([genesis]))
        return p

    def test_reads_pub_key(self):
        import tempfile
        from pathlib import Path

        with tempfile.TemporaryDirectory() as d:
            p = self._write_ledger(Path(d), {"identity": {"identity_pub_key": PUB_KEY}})
            self.assertEqual(get_pdk_salt_from_genesis(p).hex(), SALT_HEX)

    def test_falls_back_to_session_salt_when_no_pub_key(self):
        import tempfile
        from pathlib import Path

        with tempfile.TemporaryDirectory() as d:
            p = self._write_ledger(Path(d), {"identity": {}})
            self.assertEqual(get_pdk_salt_from_genesis(p), b"session-salt")

    def test_falls_back_when_ledger_corrupted(self):
        import tempfile
        from pathlib import Path

        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "ledger.json"
            p.write_text("not json")
            self.assertEqual(get_pdk_salt_from_genesis(p), b"session-salt")


class TestSeedRoundtripPerUserSalt(unittest.TestCase):
    """Group E (Python side) — seed encrypt/decrypt under the per-user PDK."""

    def test_e1_roundtrip(self):
        """E1: Python encrypts the seed under the per-user PDK and decrypts it back."""
        pdk = hashlib_pbkdf2(PASSPHRASE, bytes.fromhex(SALT_HEX), 600000)
        enc = RecoveryManager.encrypt_seed(SEED, pdk)
        self.assertEqual(RecoveryManager.decrypt_seed(enc, pdk), SEED)

    def test_e6_golden_vectors(self):
        """E6: salt + PDK golden vectors (cross-client invariant, reference)."""
        self.assertEqual(derive_pdk_salt(PUB_KEY).hex(), SALT_HEX)
        self.assertEqual(
            hashlib_pbkdf2(PASSPHRASE, bytes.fromhex(SALT_HEX), 600000).hex(),
            PDK_HEX,
        )


if __name__ == "__main__":
    unittest.main()
