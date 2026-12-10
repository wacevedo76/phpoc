"""SR-04 PDK Salt Divergence — Phase 2 (RED) documentation tests (Group F).

Asserts the doc corrections from ``docs/planning/SR04_PDK_SALT_DIVERGENCE_PHASE1.md``
Group F (F1–F3). F4 (flaw-doc status) and F5 (backlog next-action) are process
bookkeeping handled at closeout (SESSION_HANDOFF.md), not content assertions.

F1/F3 are RED until Phase 3/4 updates the docs; F2 is a GREEN "preserve" guard.

Run::

    .venv/bin/python -m pytest tests/test_sr04_docs.py -v
"""

import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
PHPSPEC = REPO_ROOT / "docs" / "spec" / "PHPSPEC.md"
FLUTTER_AGENTS = REPO_ROOT / "phpoc-flutter" / "AGENTS.md"


def _extract_section(text: str, start_marker: str, end_marker: str) -> str:
    """Return the substring between two `### `-level section headings."""
    start = text.index(start_marker)
    end = text.index(end_marker, start)
    return text[start:end]


class TestPhpSpecSaltSections(unittest.TestCase):
    def test_f1_phpspec_21_diagram_has_no_fixed_salt(self):
        """F1: PHPSPEC §2.1 key-model diagram no longer shows `"session-salt"`."""
        text = PHPSPEC.read_text()
        section = _extract_section(
            text, "### 2.1 Sovereign Key Model", "### 2.2 Seed Generation"
        )
        self.assertNotIn("session-salt", section)

    def test_f2_phpspec_24_per_user_salt_authoritative(self):
        """F2: PHPSPEC §2.4 remains the authoritative per-user-salt rule."""
        text = PHPSPEC.read_text()
        section = _extract_section(
            text,
            "### 2.4 Passphrase-Derived Key (PDK)",
            "### 2.5 Seed Encryption with PDK",
        )
        self.assertIn("SHA-256(identity_pub_key_hex.encode())[:16]", section)


class TestFlutterAgentsInvariant(unittest.TestCase):
    def test_f3_flutter_agents_invariant_updated(self):
        """F3: phpoc-flutter/AGENTS.md no longer canonizes the fixed `session-salt`."""
        text = FLUTTER_AGENTS.read_text()
        # Remove the "do not break" trap that encodes the bug as an invariant.
        self.assertNotIn("derivePdk` salt is canonical `session-salt", text)
        # The invariant must instead name the per-user salt as canonical.
        self.assertIn("per-user salt", text)


if __name__ == "__main__":
    unittest.main()
