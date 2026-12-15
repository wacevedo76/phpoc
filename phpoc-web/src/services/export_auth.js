/**
 * export_auth.js — Export with always-fresh passphrase authentication.
 *
 * The key design choice: sensitive operations (export) must ALWAYS
 * re-derive the master key from the recovery seed. The cached
 * getMasterKey() must never be used as a shortcut.
 *
 * SR-03: the recovery seed is no longer read from the raw `phpoc_seed`
 * IndexedDB key. It is recovered from the genesis `identity.recovery_seed_enc`
 * envelope (PDK-encrypted) via `recoverSeedFromGenesis`. A wrong passphrase
 * yields a wrong PDK, and decrypt() fails closed, so the export is rejected
 * with "Incorrect passphrase." before any blob is produced.
 *
 * @module export_auth
 */

import { exportLedgerFull } from './ledger_export.js';
import { recoverSeedFromGenesis } from '../crypto/seed_vault.js';
import { PBKDF2_ITERATIONS } from '../crypto/pdk.js';

// ── Public API ──────────────────────────────────────────────────────

/**
 * Authenticate with passphrase and export the full ledger.
 *
 * Recovers the seed from the genesis envelope (fail-closed), derives the
 * master key, seals the export with it, and then discards it (not cached).
 *
 * @param {object} opts
 * @param {object} opts.crypto    - CryptoService with decrypt(), deriveMasterKey(), seal()
 * @param {object} opts.storage   - Storage backend with get(key)
 * @param {string} opts.passphrase - User-provided passphrase (non-empty)
 * @param {object[]} opts.blocks   - Committed ledger blocks to export (may be [])
 * @returns {Promise<{blob: Blob, filename: string}>}
 * @throws {Error} If seed envelope missing, passphrase empty, or no data to export
 */
export async function exportWithAuth({
  crypto,
  storage,
  passphrase,
  blocks,
}) {
  // ── Validate inputs ─────────────────────────────────────────
  if (!passphrase || !String(passphrase).trim()) {
    throw new Error('Passphrase is required for export.');
  }

  blocks = blocks || [];
  if (!Array.isArray(blocks)) {
    throw new Error('Blocks must be an array.');
  }

  // ── 1. Validate data before touching any key material ───────
  if (blocks.length === 0) {
    throw new Error('No data to export.');
  }

  // ── 2. Recover the seed from the genesis envelope ────────────
  // Fail-closed: wrong passphrase ⇒ wrong PDK ⇒ decrypt() throws ⇒
  // "Incorrect passphrase." (SR-03: never read the raw phpoc_seed key).
  const genesisBlock = _findGenesisBlock(blocks);
  let seed;
  try {
    ({ seed } = recoverSeedFromGenesis(
      crypto,
      String(passphrase).trim(),
      genesisBlock,
      PBKDF2_ITERATIONS,
    ));
  } catch (err) {
    if (err.message === 'No recovery seed envelope found. The ledger may be corrupted.') {
      throw err;
    }
    throw new Error('Incorrect passphrase.');
  }

  // ── 3. Always re-derive the master key from the recovered seed ──
  const authMasterKey = crypto.deriveMasterKey(seed);

  // Defense-in-depth: non-standard crypto may return null/undefined.
  if (!authMasterKey) {
    throw new Error('Key derivation failed — crypto service returned no key.');
  }

  // ── 4. Build, seal, and return ──────────────────────────────
  const blob = await exportLedgerFull(blocks, crypto, authMasterKey);

  const filename = `ph-ledger-full-export-${new Date().toISOString().slice(0, 10)}.json`;

  return { blob, filename };
}

// ── Internal helpers ────────────────────────────────────────────────

/**
 * Find the genesis block in the chain.
 *
 * @param {object[]} blocks - Ledger blocks array.
 * @returns {object|undefined} The genesis block or undefined.
 */
function _findGenesisBlock(blocks) {
  return blocks.find(
    (b) => b.type === 'genesis' || b.block_type === 'genesis' || b.day_index === 0,
  );
}
