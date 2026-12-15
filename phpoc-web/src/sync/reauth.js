/**
 * reauth.js — Re-authentication logic (pure function, no React).
 *
 * Used by ReauthOverlay.jsx and callable from non-React contexts.
 * Performs the full re-auth flow: recover seed → derive MK → _reconcileAndClaim.
 *
 * SR-03: the seed is no longer read from the raw `phpoc_seed` key. It is
 * recovered from the genesis `identity.recovery_seed_enc` envelope via
 * `recoverSeedAndMasterKey` (fail-closed — a wrong passphrase yields a wrong
 * PDK and decrypt() throws "Incorrect passphrase.").
 */

import { SyncResult } from './sync.js';
import { recoverSeedAndMasterKey } from '../crypto/seed_vault.js';
import { PBKDF2_ITERATIONS } from '../crypto/pdk.js';
import { storePassphraseTokens } from '../crypto/passphrase_tokens.js';

const BLOCKS_KEY = 'ledger:blocks';

/**
 * Execute the re-authentication flow: recover seed → derive MK → reconcile.
 *
 * Flow:
 *   1. Validate passphrase (non-empty)
 *   2. Read the genesis block, recover the seed from its envelope
 *   3. Derive master key via crypto.deriveMasterKey(seed)
 *   4. Clear any stale MK, then set the new one
 *   5. Call sync._reconcileAndClaim(mk) — pulls remote, merges, pushes,
 *      creates fresh device cookie
 *   6. Refresh passphrase-verification tokens using the recovered PDK
 *   7. Return { success: true, genesisMismatch: boolean }
 *
 * Genesis mismatch is NOT an auth/sync failure. The user authenticated
 * successfully but the remote ledger has a different genesis block.
 * Callers should surface the "Clear Remote & Overwrite" flow.
 *
 * On failure: clears MK and throws with a user-facing error message.
 *
 * @param {string} passphrase - User's passphrase (will be trimmed)
 * @param {object} storage - Storage backend with async get(key)/set(key,val) methods
 * @param {object} crypto - CryptoService with deriveMasterKey(), setMasterKey(),
 *   clearMasterKey(), getMasterKey(), hasMasterKey(), encrypt(), sha256()
 * @param {object} sync - SyncService with _reconcileAndClaim(mk) method
 * @param {number} [iterations=600000] - PBKDF2 iterations
 * @returns {Promise<{success: boolean, genesisMismatch: boolean}>}
 * @throws {Error} With user-facing message on failure
 */
export async function performReauth(passphrase, storage, crypto, sync, iterations = PBKDF2_ITERATIONS) {
  // 1. Validate input
  const trimmed = (passphrase || '').trim();
  if (!trimmed) {
    throw new Error('Passphrase cannot be empty.');
  }

  // 2. Read the genesis block, then recover the seed from its envelope.
  //    Fail-closed: a wrong passphrase ⇒ wrong PDK ⇒ decrypt() throws
  //    "Incorrect passphrase." before any key is derived or written.
  let genesis = null;
  try {
    const blocks = await storage.get(BLOCKS_KEY);
    genesis = Array.isArray(blocks) ? blocks[0] : blocks;
  } catch {
    genesis = null;
  }

  const { seed, pdk, masterKey } = recoverSeedAndMasterKey(crypto, trimmed, genesis, iterations);

  // 3. Set master key (clear any stale MK first)
  try {
    if (typeof crypto.clearMasterKey === 'function') {
      crypto.clearMasterKey();
    }
    crypto.setMasterKey(masterKey);
  } catch (err) {
    throw new Error(`Failed to initialize crypto session: ${err.message}`);
  }

  // 5. Reconcile and claim staging ownership
  // This pulls remote blob, merges with local, pushes merged result,
  // and creates a fresh device cookie with updated TTL.
  // The genesis gate runs inside _reconcileAndClaim before any blob ops.
  let reconcileResult;
  try {
    reconcileResult = await sync._reconcileAndClaim(masterKey);
  } catch (err) {
    // Reconcile failed — clear MK so user can retry with fresh state
    try {
      if (typeof crypto.clearMasterKey === 'function') {
        crypto.clearMasterKey();
      }
    } catch {
      // Best-effort cleanup
    }
    throw new Error(
      `Sync failed: ${err.message || 'Could not reconcile with remote staging.'}`
    );
  }

  // 6. Check for genesis mismatch (non-error, user must resolve separately)
  if (reconcileResult === SyncResult.GENESIS_MISMATCH) {
    return { success: true, genesisMismatch: true };
  }

  // 7. Store/refresh passphrase verification tokens on success, using the
  //    PDK that actually decrypted the envelope (per-user salt or legacy).
  try {
    await storePassphraseTokens(storage, crypto, pdk, seed);
  } catch { /* non-critical */ }

  return { success: true, genesisMismatch: false };
}
