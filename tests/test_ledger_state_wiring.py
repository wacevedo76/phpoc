"""CLI ledger-state wiring — ph status/ph check (E1) + config toggle (F).

Phase 2 (RED) tests. Blueprint: docs/planning/CROSS_CLIENT_LEDGER_STATE_CHECK_PHASE1.md
  Group E1: ph status / ph check command
  Group F:  auto_reconcile_ledger toggle

Expected: RED — phpoc_cli/status.py does not exist yet (ImportError), and the
`status`/`check` subcommand is not registered.
"""

import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from phpoc_cli.status import format_ledger_state, run_status


class _FakeRemoteSync:
    def __init__(self, state):
        self._state = state
        self.last_local_hashes = None

    def check_ledger_state(self, local_hashes):
        self.last_local_hashes = local_hashes
        return self._state


def _blocks(*hashes):
    return [{"block_hash": h, "day_hash": h, "type": "day"} for h in hashes]


class TestFormatLedgerState(unittest.TestCase):
    """Group E1: format_ledger_state."""

    def test_E1_remote_missing(self):
        out = format_ledger_state({"remote_exists": False})
        self.assertIn("not found", out)

    def test_E1_in_sync(self):
        out = format_ledger_state({
            "remote_exists": True, "in_sync": True, "fork_type": "none",
            "fork_index": None, "local_count": 3, "remote_count": 3,
        })
        self.assertIn("in sync", out)
        self.assertIn("3", out)

    def test_E1_divergent(self):
        out = format_ledger_state({
            "remote_exists": True, "in_sync": False, "fork_type": "divergent",
            "fork_index": 5, "local_count": 10, "remote_count": 12,
        })
        self.assertIn("NOT in sync", out)
        self.assertIn("divergent", out)
        self.assertIn("block 5", out)

    def test_E1_linear_remote_and_local(self):
        for fork in ("linear_remote", "linear_local"):
            out = format_ledger_state({
                "remote_exists": True, "in_sync": False, "fork_type": fork,
                "fork_index": 3, "local_count": 3, "remote_count": 5,
            })
            self.assertIn("NOT in sync", out)
            self.assertIn(fork, out)

    def test_E1_genesis_mismatch(self):
        out = format_ledger_state({
            "remote_exists": True, "in_sync": False,
            "fork_type": "genesis_mismatch", "fork_index": 0,
            "local_count": 1, "remote_count": 1,
        })
        self.assertIn("genesis_mismatch", out)


class TestRunStatus(unittest.TestCase):
    """Group E1: run_status composes check_ledger_state + format."""

    def test_E1_run_status_passes_local_hashes(self):
        fake = _FakeRemoteSync({
            "remote_exists": True, "in_sync": True, "fork_type": "none",
            "fork_index": None, "local_count": 2, "remote_count": 2,
        })
        out = run_status(fake, _blocks("h0", "h1"))
        self.assertIn("in sync", out)
        self.assertEqual(fake.last_local_hashes, ["h0", "h1"])

    def test_E1_run_status_empty_chain(self):
        fake = _FakeRemoteSync({"remote_exists": False})
        out = run_status(fake, [])
        self.assertIn("not found", out)
        self.assertEqual(fake.last_local_hashes, [])


if __name__ == "__main__":
    unittest.main()
