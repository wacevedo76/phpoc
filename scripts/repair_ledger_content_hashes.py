#!/usr/bin/env python3
"""Repair a PHPOC ledger whose entries fail current content_hash verification.

Four entry `pauses_enc` ciphertexts in the live ledger were written by an
older client with a truncated (unauthenticatable) payload.  SR-01 made
decryption fail closed, so `verify()` now rejects those four entries even
though every block seal, prev_hash link, and entry hash is intact.

This script implements "Option B":

  1. Re-encrypt every undecryptable `pauses_enc` with an empty pause list.
  2. Recompute those entries' `content_hash` (legacy STRIP-suffix form) and
     `hash`.
  3. Re-seal every block from the first changed block to the end, using the
     ADR-029a per-type seal field whitelist and the canonical
     `json.dumps(sort_keys=True, ensure_ascii=False)` serialization.
  4. Rewrite each downstream `prev_hash` and the mirrored `{type}_hash` /
     `block_hash` fields.

Only the four damaged entries change in content; the chain hashes from block
5 onward are recomputed because the damage sits inside sealed blocks.

Zero external dependencies (D3): stdlib only.

Usage:
    python3 scripts/repair_ledger_content_hashes.py LEDGER.json [--seed BASE64]
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import json
import os
import shutil
import sys
from typing import Any

# Allow importing the project's crypto layer without installation.
_REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)

from security.crypto import CryptoManager  # noqa: E402

SEAL_FIELDS: dict[str, set[str]] = {
    "genesis": {"type", "day_index", "date", "prev_hash", "entries", "original_hash"},
    "day": {"type", "day_index", "date", "prev_hash", "entries", "original_hash"},
    "month_summary": {"type", "month", "date", "prev_hash", "original_hash"},
    "year_summary": {"type", "year", "date", "prev_hash", "original_hash"},
}

HASH_KEY: dict[str, str] = {
    "genesis": "block_hash",
    "day": "day_hash",
    "month_summary": "month_hash",
    "year_summary": "year_hash",
}


# ── Sealing (mirror of LedgerChain.computeSeal / verifySeal) ────────────


def seal_payload(block: dict[str, Any]) -> dict[str, Any]:
    """ADR-029a per-type closed-set seal field selection."""
    fields = SEAL_FIELDS.get(block.get("type", "day"))
    if fields is None:
        raise ValueError(f"Unknown block type for seal: {block.get('type')!r}")
    return {k: v for k, v in block.items() if k in fields}


def block_seal(crypto: CryptoManager, block: dict[str, Any]) -> str:
    """Canonical seal: raw-UTF-8 sorted-keys JSON (matches Flutter jsonSort)."""
    return crypto.seal(
        json.dumps(seal_payload(block), sort_keys=True, ensure_ascii=False)
    )


def verify_block_seal(crypto: CryptoManager, block: dict[str, Any]) -> bool:
    """3-way fallback seal verification (mirrors Flutter verifySeal)."""
    stored = block.get(HASH_KEY.get(block.get("type", "day"), ""))
    if not stored:
        return False
    data = seal_payload(block)
    forms = (
        json.dumps(data, sort_keys=True, ensure_ascii=False),
        json.dumps(data, sort_keys=True, ensure_ascii=False, separators=(",", ":")),
        json.dumps(data, sort_keys=True, ensure_ascii=False, indent=2),
    )
    return any(crypto.verify_seal(form, stored) for form in forms)


# ── Content hashes (mirror of Flutter verifyContentHash) ─────────────────


def _strip_form(data: dict[str, Any], crypto: CryptoManager) -> str:
    """Legacy v0.4.0+ Flutter content hash: strip `_enc`, decrypt, sort lists.

    This is the form the live ledger's stored `content_hash` values were
    produced with (verified against healthy entries).
    """
    m: dict[str, Any] = {}
    for key, value in data.items():
        if key == "content_hash":
            continue
        k, v = key, value
        if k.endswith("_enc"):
            k = k[:-4]
            if isinstance(v, str) and v:
                try:
                    v = crypto.decrypt(v)
                except Exception:
                    pass  # keep ciphertext, like the verifier does
        if isinstance(v, list):
            v = sorted(v, key=str)
        m[k] = v
    blob = json.dumps(m, sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(blob.encode()).hexdigest()


def verify_content_hash(data: dict[str, Any], stored: str, crypto: CryptoManager) -> bool:
    """Check a stored content_hash against the strip form and canonical forms."""
    if _strip_form(data, crypto) == stored:
        return True
    # Canonical KEEP-suffix form (what current writers emit).
    m: dict[str, Any] = {}
    for key, value in data.items():
        if key == "content_hash":
            continue
        v = value
        if key.endswith("_enc") and isinstance(v, str) and v:
            try:
                v = crypto.decrypt(v)
            except Exception:
                pass
        if isinstance(v, list):
            v = sorted(v, key=str)
        m[key] = v
    return hashlib.sha256(
        json.dumps(m, sort_keys=True, ensure_ascii=False).encode()
    ).hexdigest() == stored


def entry_hash(data: dict[str, Any]) -> str:
    """Canonical entry hash: sha256(sorted, indent=2) — cross-client standard."""
    return hashlib.sha256(
        json.dumps(data, sort_keys=True, ensure_ascii=False, indent=2).encode()
    ).hexdigest()


# ── Repair ──────────────────────────────────────────────────────────────


def repair(blocks: list[dict[str, Any]], crypto: CryptoManager) -> dict[str, int]:
    """Repair undecryptable `pauses_enc` fields and re-seal downstream blocks."""
    stats = {"entries_repaired": 0, "blocks_resealed": 0}

    # 1) Repair damaged entries (content only).
    for block in blocks:
        if block.get("type", "day") != "day":
            continue
        for entry in block.get("entries", []):
            data = entry.get("data")
            if not isinstance(data, dict):
                continue
            stored = data.get("content_hash")
            if not stored:
                continue
            if verify_content_hash(data, stored, crypto):
                continue
            blob = data.get("pauses_enc")
            if isinstance(blob, str) and blob:
                try:
                    crypto.decrypt(blob)
                except Exception:
                    data["pauses_enc"] = crypto.encrypt("[]")
                    stats["entries_repaired"] += 1
            data["content_hash"] = _strip_form(data, crypto)
            entry["hash"] = entry_hash(data)

    if stats["entries_repaired"] == 0:
        return stats

    # 2) Re-seal from the first block that no longer verifies to the end.
    blocks_list = blocks
    first_bad = None
    for i, block in enumerate(blocks_list):
        if block.get("type") == "genesis":
            if not verify_block_seal(crypto, block):
                raise RuntimeError("genesis seal does not verify — cannot repair")
            continue
        if not verify_block_seal(crypto, block):
            first_bad = i
            break
    if first_bad is None:
        return stats

    prev_hash = blocks_list[first_bad - 1][HASH_KEY[blocks_list[first_bad - 1]["type"]]]
    for i in range(first_bad, len(blocks_list)):
        block = blocks_list[i]
        block["prev_hash"] = prev_hash
        seal = block_seal(crypto, block)
        hk = HASH_KEY[block["type"]]
        block[hk] = seal
        if "block_hash" in block:
            block["block_hash"] = seal
        prev_hash = seal
        stats["blocks_resealed"] += 1

    return stats


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("ledger", help="path to phpoc_ledger_backup.json")
    parser.add_argument(
        "--seed",
        default=os.environ.get("PHPOC_RECOVERY_SEED", ""),
        help="base64 Recovery Seed (or set PHPOC_RECOVERY_SEED)",
    )
    parser.add_argument(
        "--no-backup",
        action="store_true",
        help="skip the .bac backup copy",
    )
    args = parser.parse_args(argv)

    if not args.seed:
        parser.error("a Recovery Seed is required (--seed or PHPOC_RECOVERY_SEED)")

    with open(args.ledger, "r", encoding="utf-8") as fh:
        blocks = json.load(fh)

    if not isinstance(blocks, list) or not blocks:
        parser.error("ledger file must contain a JSON array of blocks")

    seed = base64.b64decode(args.seed)
    crypto = CryptoManager(seed)

    if not args.no_backup:
        backup = args.ledger + ".bac"
        if not os.path.exists(backup):
            shutil.copy2(args.ledger, backup)
            print(f"backup written: {backup}")

    stats = repair(blocks, crypto)
    print(f"entries repaired: {stats['entries_repaired']}")
    print(f"blocks resealed:  {stats['blocks_resealed']}")

    with open(args.ledger, "w", encoding="utf-8") as fh:
        json.dump(blocks, fh, ensure_ascii=False, indent=2)
        fh.write("\n")

    print(f"ledger written: {args.ledger}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
