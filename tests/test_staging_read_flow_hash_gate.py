"""test_staging_read_flow_hash_gate.py — ADR-034 P3 read-flow hash gate (Phase 2 RED).

Read-flow hash gate (group G): when the fast-path phase finds a matching
device specifier, it compares the remote cookie's ``staging_hash`` against the
local cookie's ``last_seen_hash`` and short-circuits the expensive blob
pull+merge+push when they are equal.

Groups:
  G-Python (G1–G6):
    G1 equal hashes → READY with NO blob pull (skip blob I/O).
    G2 differing hashes → blob is pulled (reconcile).
    G3 remote lacks staging_hash (legacy) → blob pulled (treat as changed).
    G4 local lacks last_seen_hash (first run) → blob pulled (treat as changed).
    G5 specifier mismatch → REAUTH_NEEDED even when hashes match.
    G6 after a differing-hash reconcile, last_seen_hash is refreshed.

RED expectations:
  G1 fails (current check_and_sync always calls _push_on_fast_path → always
  pulls the blob; no hash gate exists yet).
  G2/G3/G4/G5/G6 are guards (current behavior already pulls / reauths /
  refreshes the baseline via _push_on_fast_path).

Blueprint: docs/planning/STAGING_READ_FLOW_HASH_GATE_PHASE1.md
"""

import json
import hashlib
import time
import uuid
from pathlib import Path
from unittest.mock import MagicMock

from domain.staging.service import StagingService, SyncCheckResult
from domain.cookie.device_cookie import META_FILE
from domain.staging.row_merge import dtoToCanonicalRow, compute_staging_hash
from security.device_identity import DeviceIdentity

from tests.conftest import TEST_MASTER_KEY, DEVICE_A_UUID, TransportSpy


# ── Test helpers (mirror test_staging_mutation_wiring.py) ──────────────────

HASH_A = "a" * 64
HASH_B = "b" * 64


def _make_crypto_with_mk(master_key: bytes = TEST_MASTER_KEY) -> MagicMock:
    crypto = MagicMock()
    crypto.master_key = master_key

    def encrypt_side_effect(text):
        if isinstance(text, bytes):
            text = text.decode()
        return f"plain:{text}"

    def decrypt_side_effect(val):
        if val is None:
            return None
        if isinstance(val, str):
            if val.startswith("plain:"):
                return val[6:]
            if val.startswith("ENC:"):
                return val[4:]
            return val
        return str(val)

    crypto.encrypt.side_effect = encrypt_side_effect
    crypto.decrypt.side_effect = decrypt_side_effect
    return crypto


def _make_device_provider(device_id: str) -> MagicMock:
    provider = MagicMock()
    provider.get_device_identity.return_value = DeviceIdentity(
        device_id=device_id,
        device_proof=f"proof-{device_id}",
        device_label="Test",
    )
    return provider


def _make_staging_store(initial_entries=None):
    store = MagicMock()
    store._entries = list(initial_entries) if initial_entries else []

    def read_entries():
        return list(store._entries)

    def write_entries(entries):
        store._entries[:] = list(entries)

    store.read_entries.side_effect = read_entries
    store.write_entries.side_effect = write_entries
    return store


def _make_service(data_dir, *, transport=None, device_id=DEVICE_A_UUID,
                  local_entries=None):
    crypto = _make_crypto_with_mk()
    store = _make_staging_store(local_entries)
    device_provider = _make_device_provider(device_id)
    svc = StagingService(
        crypto,
        store,
        transport=transport,
        device_id_provider=device_provider,
        data_dir=str(data_dir),
    )
    return svc, store


def _raw_entry(title, start_epoch, *, end_epoch=None, updated_at=None):
    eid = str(uuid.uuid4())
    data = {
        "title": title,
        "duration": (end_epoch - start_epoch) if end_epoch else 0,
        "is_active": False,
        "is_paused": False,
        "startTime_enc": f"plain:{start_epoch}",
        "endTime_enc": f"plain:{end_epoch}" if end_epoch else None,
        "pauses_enc": "plain:[]",
        "metadata_enc": "plain:{}",
        "tags": [],
        "entry_id": eid,
    }
    if updated_at is not None:
        data["updated_at"] = updated_at
    raw = {
        "hash": hashlib.sha256(json.dumps(data, sort_keys=True).encode()).hexdigest(),
        "data": data,
        "start_epoch": start_epoch,
    }
    if updated_at is not None:
        raw["updated_at"] = updated_at
    return raw


def _write_meta(data_dir, *, specifier="spec-123", creation_time=None,
                last_seen_hash=None, last_seen_seq=None):
    data_dir.mkdir(parents=True, exist_ok=True)
    meta = {"device_specifier": specifier}
    meta["creation_time"] = (
        int(time.time() * 1000) if creation_time is None else creation_time
    )
    if last_seen_hash is not None:
        meta["last_seen_hash"] = last_seen_hash
    if last_seen_seq is not None:
        meta["last_seen_seq"] = last_seen_seq
    (data_dir / META_FILE).write_text(json.dumps(meta))


def _read_meta(data_dir):
    return json.loads((data_dir / META_FILE).read_text())


def _set_remote_cookie(spy, *, specifier, staging_hash=None, seq=1):
    """Pre-populate the remote cookie with an optional staging_hash."""
    cookie = {
        "device_uuid": DEVICE_A_UUID,
        "device_specifier": specifier,
        "seq": seq,
    }
    if staging_hash is not None:
        cookie["staging_hash"] = staging_hash
    spy.set_cookie(json.dumps(cookie).encode("utf-8"))


def _canonical_hash(svc, device_id=DEVICE_A_UUID):
    dtos = svc._local.read_entries()
    canonical = [dtoToCanonicalRow(d, device_id, 0) for d in dtos]
    return compute_staging_hash(canonical)


# ──────────────────────────────────────────────────────────────────────────
# Group G-Python — read-flow hash gate
# ──────────────────────────────────────────────────────────────────────────


def test_G1_equal_hash_skips_blob_pull(tmp_path, transport_spy):
    """G1: matching specifier + equal hashes → READY with NO blob pull."""
    data_dir = tmp_path / "phpoc_data"
    entry = _raw_entry("Task A", 1000, end_epoch=2000, updated_at=123456)
    svc, _ = _make_service(data_dir, transport=transport_spy, local_entries=[entry])
    _write_meta(data_dir, specifier="s1", last_seen_hash=HASH_A)
    _set_remote_cookie(transport_spy, specifier="s1", staging_hash=HASH_A)

    result = svc.check_and_sync()

    assert result == SyncCheckResult.READY
    assert transport_spy.pull_blob_calls == 0, (
        "equal hashes must skip the blob pull; got "
        f"{transport_spy.pull_blob_calls} blob pull(s)"
    )


def test_G2_differing_hash_pulls_blob(tmp_path, transport_spy):
    """G2: matching specifier + differing hashes → blob is pulled (reconcile)."""
    data_dir = tmp_path / "phpoc_data"
    entry = _raw_entry("Task A", 1000, end_epoch=2000, updated_at=123456)
    svc, _ = _make_service(data_dir, transport=transport_spy, local_entries=[entry])
    _write_meta(data_dir, specifier="s1", last_seen_hash=HASH_A)
    _set_remote_cookie(transport_spy, specifier="s1", staging_hash=HASH_B)

    result = svc.check_and_sync()

    assert result == SyncCheckResult.READY
    assert transport_spy.pull_blob_calls >= 1


def test_G3_missing_remote_hash_pulls_blob(tmp_path, transport_spy):
    """G3: remote cookie lacks staging_hash (legacy) → treat as changed, pull."""
    data_dir = tmp_path / "phpoc_data"
    entry = _raw_entry("Task A", 1000, end_epoch=2000, updated_at=123456)
    svc, _ = _make_service(data_dir, transport=transport_spy, local_entries=[entry])
    _write_meta(data_dir, specifier="s1", last_seen_hash=HASH_A)
    _set_remote_cookie(transport_spy, specifier="s1", staging_hash=None)

    result = svc.check_and_sync()

    assert result == SyncCheckResult.READY
    assert transport_spy.pull_blob_calls >= 1


def test_G4_missing_local_hash_pulls_blob(tmp_path, transport_spy):
    """G4: local cookie lacks last_seen_hash (first run) → treat as changed, pull."""
    data_dir = tmp_path / "phpoc_data"
    entry = _raw_entry("Task A", 1000, end_epoch=2000, updated_at=123456)
    svc, _ = _make_service(data_dir, transport=transport_spy, local_entries=[entry])
    _write_meta(data_dir, specifier="s1", last_seen_hash=None)
    _set_remote_cookie(transport_spy, specifier="s1", staging_hash=HASH_A)

    result = svc.check_and_sync()

    assert result == SyncCheckResult.READY
    assert transport_spy.pull_blob_calls >= 1


def test_G5_specifier_mismatch_forces_reauth(tmp_path, transport_spy):
    """G5: specifier mismatch → REAUTH_NEEDED even when the hashes match."""
    data_dir = tmp_path / "phpoc_data"
    entry = _raw_entry("Task A", 1000, end_epoch=2000, updated_at=123456)
    svc, _ = _make_service(data_dir, transport=transport_spy, local_entries=[entry])
    _write_meta(data_dir, specifier="s1", last_seen_hash=HASH_A)
    _set_remote_cookie(transport_spy, specifier="s2", staging_hash=HASH_A)

    result = svc.check_and_sync()

    assert result == SyncCheckResult.REAUTH_NEEDED


def test_G6_reconcile_refreshes_last_seen_hash(tmp_path, transport_spy):
    """G6: after a differing-hash reconcile, last_seen_hash is refreshed."""
    data_dir = tmp_path / "phpoc_data"
    entry = _raw_entry("Task A", 1000, end_epoch=2000, updated_at=123456)
    svc, _ = _make_service(data_dir, transport=transport_spy, local_entries=[entry])
    _write_meta(data_dir, specifier="s1", last_seen_hash=HASH_A)
    _set_remote_cookie(transport_spy, specifier="s1", staging_hash=HASH_B)

    svc.check_and_sync()

    meta = _read_meta(data_dir)
    assert meta["last_seen_hash"] == _canonical_hash(svc)
