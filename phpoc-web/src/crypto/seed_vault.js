/**
 * seed_vault.js — recovery-seed envelope helpers (SR-03).
 *
 * The recovery seed is no longer persisted as a raw `phpoc_seed` IndexedDB
 * key. Its source of truth is the genesis block's `identity.recovery_seed_enc`
 * envelope (already PDK-encrypted by buildGenesisBlock in chain.js). This
 * module provides the pure extraction + recovery helpers shared by login,
 * export auth, re-auth, and re-key.
 *
 * Fail-closed contract (SR-01 + SR-03): the envelope is decrypted with the
 * PDK derived from the passphrase. A wrong passphrase yields a wrong PDK, and
 * `crypto.decrypt()` throws on the AES-GCM auth-tag mismatch, so the raw seed
 * is never recovered — and never written — for a wrong passphrase.
 */

import { candidatePdks, identityPubKeyFromGenesis, PBKDF2_ITERATIONS } from './pdk.js';

/**
 * Extract the PDK-encrypted seed envelope from a genesis block.
 *
 * @param {object|null|undefined} genesisBlock - Genesis block object.
 * @returns {{ identityPubKey: string|null, recoverySeedEnc: string }|null}
 *   The envelope, or null when the genesis block lacks a seed envelope.
 */
export function seedEnvelopeFromGenesis(genesisBlock) {
  if (
    genesisBlock &&
    genesisBlock.identity &&
    typeof genesisBlock.identity.recovery_seed_enc === 'string' &&
    genesisBlock.identity.recovery_seed_enc.length > 0
  ) {
    return {
      identityPubKey: identityPubKeyFromGenesis(genesisBlock),
      recoverySeedEnc: genesisBlock.identity.recovery_seed_enc,
    };
  }
  return null;
}

/**
 * Recover the raw recovery seed by decrypting the genesis envelope with the
 * PDK derived from the passphrase (per-user salt first, legacy fixed salt
 * fallback).
 *
 * @param {object} crypto - CryptoService-like with derivePdkSalt/derivePdkWithSalt/
 *   derivePdk/decrypt/deriveMasterKey.
 * @param {string} passphrase - User's passphrase.
 * @param {object|null|undefined} genesisBlock - Genesis block.
 * @param {number} [iterations=600000] - PBKDF2 iterations.
 * @returns {{ seed: string, pdk: string }} Recovered seed + the matched PDK
 *   (so callers can refresh passphrase-verification tokens without re-deriving).
 * @throws {Error} "No recovery seed envelope found…" when the envelope is missing.
 * @throws {Error} "Incorrect passphrase." when no candidate PDK decrypts a valid seed.
 */
export function recoverSeedFromGenesis(
  crypto,
  passphrase,
  genesisBlock,
  iterations = PBKDF2_ITERATIONS,
) {
  const envelope = seedEnvelopeFromGenesis(genesisBlock);
  if (!envelope) {
    throw new Error('No recovery seed envelope found. The ledger may be corrupted.');
  }

  const trimmed = (passphrase || '').trim();
  if (!trimmed) {
    throw new Error('Passphrase cannot be empty.');
  }

  for (const pdk of candidatePdks(crypto, trimmed, iterations, envelope.identityPubKey)) {
    try {
      const seed = crypto.decrypt(envelope.recoverySeedEnc, pdk);
      if (_isValidSeed(crypto, seed)) {
        return { seed, pdk };
      }
    } catch {
      // wrong key — try the next candidate PDK
    }
  }

  throw new Error('Incorrect passphrase.');
}

/**
 * Recover the seed AND derive the master key from it, in one fail-closed step.
 *
 * Consolidates the duplicated "recover → deriveMasterKey" sequence from login
 * and re-auth. The seed is never persisted; the master key is returned for the
 * caller to set (or discard, in export's case).
 *
 * @returns {{ seed: string, pdk: string, masterKey: string }}
 * @throws {Error} "Incorrect passphrase." / "No recovery seed envelope found…"
 * @throws {Error} "Authentication failed: …" when deriveMasterKey throws.
 */
export function recoverSeedAndMasterKey(
  crypto,
  passphrase,
  genesisBlock,
  iterations = PBKDF2_ITERATIONS,
) {
  const { seed, pdk } = recoverSeedFromGenesis(crypto, passphrase, genesisBlock, iterations);
  let masterKey;
  try {
    masterKey = crypto.deriveMasterKey(seed);
  } catch (err) {
    throw new Error(`Authentication failed: ${err.message}`);
  }
  return { seed, pdk, masterKey };
}

/**
 * Validate a recovered seed: non-empty base64 that derives a 64-hex master key.
 * Defense-in-depth — real WASM decrypt() already fails closed, so a successful
 * decrypt should always be a valid seed, but this guards malformed envelopes.
 */
function _isValidSeed(crypto, seed) {
  if (typeof seed !== 'string' || seed.length < 10) return false;
  try {
    const mk = crypto.deriveMasterKey(seed);
    return typeof mk === 'string' && mk.length === 64;
  } catch {
    return false;
  }
}
