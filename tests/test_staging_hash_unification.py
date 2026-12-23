"""ADR-034 P4 — staging hash unification (Group I) — Phase 2 (RED).

Blueprint: docs/planning/STAGING_POLLING_REMOVAL_HASH_UNIFICATION_PHASE1.md

Group I (4 assertions): retire the F3 ``.last_push_hash`` raw-SHA side channel.
P3 made the canonical, key-independent ``staging_hash`` (device cookie) the
single change-detection authority. P4 deletes the legacy F3 raw-hash file
helpers and switches the fast-path ``local_changed`` decision from the raw
MK-dependent hash to ``compute_staging_hash(canonical_rows) != last_seen_hash``.

Every assertion here targets the FUTURE Phase 3 API and must be RED until
Phase 3 lands:

  I1  ``push_to_remote(mk)`` no longer writes ``.last_push_hash``.
  I2  ``_push_on_fast_path`` with a stale ``.last_push_hash`` file still
      decides ``local_changed`` from the canonical hash vs ``last_seen_hash``
      (the stale file is ignored).
  I3  ``push_blob_only(mk)`` no longer writes ``.last_push_hash``.
  I4  the F3 helpers are gone (``not hasattr``).
"""

import hashlib
import json
import time

import pytest

from domain.staging.service import StagingService, SyncCheckResult

from tests.conftest import (
    TEST_MASTER_KEY,
    DEVICE_A_UUID,
    make_local_cookie,
    make_remote_cookie_bytes,
)

from tests.test_staging_sync_optimization import (
    _make_crypto_with_mk,
    _make_staging_store,
    _make_device_provider,
)


@pytest.fixture
def svc_with_spy(cookie_dir, transport_spy):
    """Build a StagingService wired to a TransportSpy and temp cookie dir."""
    crypto = _make_crypto_with_mk(TEST_MASTER_KEY)
    store = _make_staging_store()
    provider = _make_device_provider(DEVICE_A_UUID)
    svc = StagingService(
        crypto=crypto,
        staging_store=store,
        transport=transport_spy,
        device_id_provider=provider,
        cookie_ttl_minutes=30,
        data_dir=str(cookie_dir),
    )
    return svc, transport_spy, cookie_dir, store


def _raw_hash(raw_entries):
    """Mirror the retired F3 raw-hash computation (sorted, sort_keys=True).

    Used only to seed a *stale* ``.last_push_hash`` file in I2 — the point is
    to prove the new code ignores whatever this file contains.
    """
    sorted_raw = sorted(raw_entries, key=lambda e: e.get("start_epoch", 0))
    return hashlib.sha256(
        json.dumps(sorted_raw, sort_keys=True).encode()
    ).hexdigest()


# ---------------------------------------------------------------------------
# I4 — F3 helpers removed
# ---------------------------------------------------------------------------

def test_I4_f3_push_hash_helpers_removed(svc_with_spy):
    svc, _spy, _cookie_dir, _store = svc_with_spy

    assert not hasattr(svc, "_push_hash_path"), "I4: _push_hash_path must be deleted"
    assert not hasattr(svc, "_compute_staging_hash"), "I4: _compute_staging_hash must be deleted"
    assert not hasattr(svc, "_get_last_push_hash"), "I4: _get_last_push_hash must be deleted"
    assert not hasattr(svc, "_save_last_push_hash"), "I4: _save_last_push_hash must be deleted"
    assert not hasattr(svc, "_update_push_hash"), "I4: _update_push_hash must be deleted"


# ---------------------------------------------------------------------------
# I1 — push_to_remote no longer writes .last_push_hash
# ---------------------------------------------------------------------------

def test_I1_push_to_remote_does_not_write_last_push_hash(svc_with_spy):
    svc, _spy, cookie_dir, _store = svc_with_spy
    cookie_dir.mkdir(parents=True, exist_ok=True)

    svc.capture("Task", 1000, stop_epoch=2000)
    svc.push_to_remote(TEST_MASTER_KEY)

    assert not (cookie_dir / ".last_push_hash").exists(), (
        "I1: push_to_remote must not write the legacy .last_push_hash file — "
        "the cookie staging_hash is now the only baseline"
    )


# ---------------------------------------------------------------------------
# I3 — push_blob_only no longer writes .last_push_hash
# ---------------------------------------------------------------------------

def test_I3_push_blob_only_does_not_write_last_push_hash(svc_with_spy):
    svc, _spy, cookie_dir, _store = svc_with_spy
    cookie_dir.mkdir(parents=True, exist_ok=True)

    svc.capture("Task", 1000, stop_epoch=2000)
    svc.push_blob_only(TEST_MASTER_KEY)

    assert not (cookie_dir / ".last_push_hash").exists(), (
        "I3: push_blob_only must not write the legacy .last_push_hash file "
        "(mirrors I1 for the blob-only path)"
    )


# ---------------------------------------------------------------------------
# I2 — stale .last_push_hash file ignored; local_changed from canonical hash
# ---------------------------------------------------------------------------

def test_I2_stale_last_push_hash_file_is_ignored(svc_with_spy):
    svc, spy, cookie_dir, store = svc_with_spy

    specifier = "i2"
    now = int(time.time() * 1000)
    make_local_cookie(cookie_dir, specifier=specifier, creation_time_epoch_ms=now - 120_000)
    spy.set_cookie(make_remote_cookie_bytes(specifier=specifier, device_uuid=DEVICE_A_UUID))

    svc.capture("Task", 1000, stop_epoch=2000)

    # Seed a STALE .last_push_hash matching the current raw staging. Under the
    # retired F3 semantics this would make local_changed == False → skip push.
    raw = store.read_entries()
    (cookie_dir / ".last_push_hash").write_text(json.dumps(_raw_hash(raw)))

    # No last_seen_hash in the local cookie → the canonical-hash decision is
    # "first run, fail-open" → local_changed == True → push MUST happen.
    push_count_before = len(spy.push_blob_calls)
    result = svc.check_and_sync()

    assert result == SyncCheckResult.READY
    assert len(spy.push_blob_calls) > push_count_before, (
        "I2: the stale .last_push_hash file must be ignored — local_changed "
        "is decided from the canonical staging_hash vs last_seen_hash, not the "
        "raw-hash file"
    )
