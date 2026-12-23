"""Cross-client ledger state check — RemoteLedgerSync.check_ledger_state.

Phase 2 (RED) tests. Blueprint: docs/planning/CROSS_CLIENT_LEDGER_STATE_CHECK_PHASE1.md
  Group B: result shape + existence semantics
  Group C: divergence detection (stale cases)
  Group D: side-effect-free / warn-and-defer
  Group F1: auto_reconcile_ledger config default

Expected: RED — RemoteLedgerSync.check_ledger_state does not exist yet
(AttributeError), and the auto_reconcile_ledger config key is absent
(KeyError). Phase 3 adds check_ledger_state (composes pull_hash_index +
compare_hash_indexes) and the config default.
"""

import hashlib
import json
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from domain.ledger.remote_sync import RemoteLedgerSync
from security.config_manager import ConfigManager

TEST_MASTER_KEY = b"\x01\x02\x03\x04\x05\x06\x07\x08" * 4  # 32 bytes

HASH_INDEX_JSON = "ledger/hash_index.json"
HASH_INDEX_SHA256 = "ledger/hash_index.sha256"

CANONICAL_KEYS = {
    "remote_exists", "in_sync", "fork_type", "fork_index",
    "local_count", "remote_count",
}


class HashIndexTransport:
    """Transport spy serving ledger/hash_index.{json,sha256}."""

    def __init__(self, hashes=None, tampered_sha=False, missing=False):
        self._blobs = {}
        self.pull_paths = []
        if not missing and hashes is not None:
            payload = json.dumps(hashes).encode("utf-8")
            digest = hashlib.sha256(payload).hexdigest()
            if tampered_sha:
                digest = "0" * 64
            self._blobs[HASH_INDEX_JSON] = payload
            self._blobs[HASH_INDEX_SHA256] = digest.encode("utf-8")

    def pull(self, path, timeout_ms=None):
        self.pull_paths.append(path)
        return self._blobs.get(path)

    def push(self, path, data, timeout_ms=None):
        self._blobs[path] = data

    def list_files(self, prefix, timeout_ms=None):
        return sorted(k.split("/")[-1] for k in self._blobs if k.startswith(prefix))


def _make_sync(transport):
    return RemoteLedgerSync(transport=transport, master_key=TEST_MASTER_KEY)


class TestCheckLedgerStateShape(unittest.TestCase):
    """Group B: result shape + existence semantics."""

    def test_B1_result_has_exactly_6_canonical_keys(self):
        sync = _make_sync(HashIndexTransport(hashes=["g"]))
        result = sync.check_ledger_state(["g"])
        self.assertEqual(set(result.keys()), CANONICAL_KEYS)

    def test_B2_no_transport_returns_false(self):
        sync = _make_sync(HashIndexTransport(missing=True))
        result = sync.check_ledger_state(["g"])
        self.assertFalse(result["remote_exists"])
        self.assertIsNone(result["fork_type"])
        self.assertEqual(result["remote_count"], 0)
        self.assertFalse(result["in_sync"])

    def test_B3_hash_index_missing_returns_false(self):
        sync = _make_sync(HashIndexTransport(missing=True))
        result = sync.check_ledger_state(["g"])
        self.assertFalse(result["remote_exists"])
        self.assertIsNone(result["fork_type"])

    def test_B4_hash_index_present_returns_true(self):
        sync = _make_sync(HashIndexTransport(hashes=["g"]))
        result = sync.check_ledger_state(["g"])
        self.assertTrue(result["remote_exists"])

    def test_B5_tampered_sha_returns_false(self):
        sync = _make_sync(HashIndexTransport(hashes=["g"], tampered_sha=True))
        result = sync.check_ledger_state(["g"])
        self.assertFalse(result["remote_exists"])

    def test_B6_in_sync_iff_none(self):
        sync = _make_sync(HashIndexTransport(hashes=["g", "a"]))
        result = sync.check_ledger_state(["g", "a"])
        self.assertTrue(result["in_sync"])
        self.assertEqual(result["fork_type"], "none")

        sync2 = _make_sync(HashIndexTransport(hashes=["g", "x"]))
        result2 = sync2.check_ledger_state(["g", "a"])
        self.assertFalse(result2["in_sync"])

    def test_B7_counts_reflect_lengths(self):
        sync = _make_sync(HashIndexTransport(hashes=["g", "a", "b"]))
        result = sync.check_ledger_state(["g", "a"])
        self.assertEqual(result["local_count"], 2)
        self.assertEqual(result["remote_count"], 3)

    def test_B8_remote_missing_implies_not_in_sync(self):
        sync = _make_sync(HashIndexTransport(missing=True))
        result = sync.check_ledger_state(["g"])
        self.assertFalse(result["remote_exists"])
        self.assertFalse(result["in_sync"])


class TestCheckLedgerStateDivergence(unittest.TestCase):
    """Group C: divergence detection."""

    def test_C1_same_length_divergence(self):
        sync = _make_sync(HashIndexTransport(hashes=["g", "x"]))
        result = sync.check_ledger_state(["g", "y"])
        self.assertEqual(result["fork_type"], "divergent")
        self.assertEqual(result["fork_index"], 1)
        self.assertFalse(result["in_sync"])

    def test_C2_remote_newer(self):
        sync = _make_sync(HashIndexTransport(hashes=["g", "a", "b"]))
        result = sync.check_ledger_state(["g", "a"])
        self.assertEqual(result["fork_type"], "linear_remote")

    def test_C3_local_newer(self):
        sync = _make_sync(HashIndexTransport(hashes=["g", "a"]))
        result = sync.check_ledger_state(["g", "a", "b"])
        self.assertEqual(result["fork_type"], "linear_local")

    def test_C4_genesis_mismatch(self):
        sync = _make_sync(HashIndexTransport(hashes=["x"]))
        result = sync.check_ledger_state(["g"])
        self.assertEqual(result["fork_type"], "genesis_mismatch")

    def test_C5_identical(self):
        sync = _make_sync(HashIndexTransport(hashes=["g", "a"]))
        result = sync.check_ledger_state(["g", "a"])
        self.assertEqual(result["fork_type"], "none")
        self.assertTrue(result["in_sync"])


class TestCheckLedgerStateSideEffectFree(unittest.TestCase):
    """Group D: side-effect-free / warn-and-defer."""

    def test_D1_only_pulls_hash_index_paths(self):
        transport = HashIndexTransport(hashes=["g"])
        sync = _make_sync(transport)
        sync.check_ledger_state(["g"])
        self.assertEqual(
            set(transport.pull_paths), {HASH_INDEX_JSON, HASH_INDEX_SHA256}
        )

    def test_D2_divergence_does_not_mutate_inputs(self):
        local = ["g", "a"]
        sync = _make_sync(HashIndexTransport(hashes=["g", "x"]))
        result = sync.check_ledger_state(local)
        self.assertEqual(result["fork_type"], "divergent")
        self.assertEqual(local, ["g", "a"])

    def test_D3_result_carries_fork_type(self):
        sync = _make_sync(HashIndexTransport(hashes=["g", "x"]))
        result = sync.check_ledger_state(["g", "y"])
        self.assertEqual(result["fork_type"], "divergent")

    def test_D4_idempotent(self):
        sync = _make_sync(HashIndexTransport(hashes=["g", "a"]))
        self.assertEqual(
            sync.check_ledger_state(["g", "a"]),
            sync.check_ledger_state(["g", "a"]),
        )


class TestAutoReconcileConfigDefault(unittest.TestCase):
    """Group F1: auto_reconcile_ledger default true."""

    def test_F1_default_is_true(self):
        self.assertTrue(ConfigManager.DEFAULTS["remote"]["auto_reconcile_ledger"])


if __name__ == "__main__":
    unittest.main()
