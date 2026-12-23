"""ADR-034 P4 — daemon polling removal (DS4, Group D) — Phase 2 (RED).

Blueprint: docs/planning/STAGING_POLLING_REMOVAL_HASH_UNIFICATION_PHASE1.md

D4: ``_run_event_loop`` never calls ``pull_check()`` on a time interval — the
60-second remote-drift probe is gone. The file-watcher → debounced ``sync()``
push remains the only background trigger.

RED until Phase 3 removes the 60s ``pull_check`` block from the loop.
"""

import tempfile
from pathlib import Path
from unittest.mock import MagicMock, patch
import unittest


class TestDaemonEventLoopNoPolling(unittest.TestCase):
    """D4: the event loop is event-driven only — no periodic pull_check."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        from phpoc_cli.daemon import PhDaemon
        self.daemon = PhDaemon(self.tmp)

    def test_D4_event_loop_never_calls_pull_check(self):
        """D4: _run_event_loop must not call pull_check() on a time interval.

        The file-watcher → debounced sync() push remains (asserted via
        ``mock_worker.sync.assert_called_once()``). The periodic 60-second
        remote drift probe was removed in P4, so ``pull_check`` must never
        fire even across several loop iterations.
        """
        with (
            patch.object(
                self.daemon,
                "_create_file_watcher",
                return_value=MagicMock(has_changes=MagicMock(
                    side_effect=[True, False, StopIteration])),
            ),
            patch("phpoc_cli.daemon.DebounceQueue") as mock_dq_cls,
            patch("phpoc_cli.daemon_sync.SyncWorker") as mock_sw_cls,
            patch("signal.signal"),
            patch("time.sleep", side_effect=[None, None, StopIteration]),
            patch.object(self.daemon, "_publish_status"),
        ):
            mock_dq = MagicMock()
            mock_dq.is_ready.side_effect = [True, False, StopIteration]
            mock_dq_cls.return_value = mock_dq
            mock_worker = MagicMock()
            mock_worker.sync.return_value = MagicMock(success=True)
            mock_worker.pull_check.return_value = MagicMock(success=True)
            mock_sw_cls.return_value = mock_worker
            try:
                self.daemon._run_event_loop()
            except StopIteration:
                pass

        mock_worker.pull_check.assert_not_called()
        mock_worker.sync.assert_called_once()
