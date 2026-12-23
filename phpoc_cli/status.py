"""ph status / ph check — cross-client ledger state check (CLI).

Wraps `RemoteLedgerSync.check_ledger_state` into a human-readable status
report for the `ph status` / `ph check` subcommands.
"""

from domain.ledger.helpers import get_block_hash


def format_ledger_state(state: dict) -> str:
    """Format a `check_ledger_state` result as a human-readable string."""
    if not state.get("remote_exists"):
        return "Remote ledger: not found (no remote configured or no block files)."

    local = state.get("local_count", 0)
    remote = state.get("remote_count", 0)

    if state.get("in_sync"):
        return f"Ledger in sync — local {local} block(s), remote {remote} block(s)."

    fork = state.get("fork_type")
    idx = state.get("fork_index")
    where = f" at block {idx}" if idx is not None else ""
    return (
        f"Ledger NOT in sync — {fork}{where} "
        f"(local {local}, remote {remote})."
    )


def run_status(remote_sync, local_chain) -> str:
    """Run the state check against the remote and format the result.

    Args:
        remote_sync: A `RemoteLedgerSync` (exposes `check_ledger_state`).
        local_chain: Local ledger chain (list of block dicts).

    Returns:
        A human-readable status string.
    """
    local_hashes = [get_block_hash(b) for b in (local_chain or [])]
    state = remote_sync.check_ledger_state(local_hashes)
    return format_ledger_state(state)
