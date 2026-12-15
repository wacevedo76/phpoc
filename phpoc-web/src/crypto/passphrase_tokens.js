/**
 * passphrase_tokens.js — passphrase-verification token storage (SR-03/SR-04).
 *
 * Two tokens prove passphrase knowledge without ever storing the passphrase or
 * the raw seed:
 *   - `phpoc_passphrase_hash` — sha256(PDK + ':' + seed), a fast equality check.
 *   - `phpoc_pdk_token` — the constant VERIFY_TOKEN encrypted under the PDK,
 *     so only the correct PDK decrypts it (fail-closed, SR-01).
 *
 * This module is the single writer of both tokens, shared by login, re-auth,
 * re-key, and the onboarding flows (new ledger / import / worker connect). It
 * centralizes the key names so `phpoc_passphrase_hash` / `phpoc_pdk_token`
 * are defined once instead of being copied across four files.
 */

export const PASSPHRASE_HASH_KEY = 'phpoc_passphrase_hash';
export const PDK_TOKEN_KEY = 'phpoc_pdk_token';
export const VERIFY_TOKEN = 'phpoc_pdk_verify';

/**
 * Store/refresh both passphrase-verification tokens derived from a PDK.
 *
 * @param {object} storage - Storage backend with async set(key, val).
 * @param {object} crypto - CryptoService-like with sha256()/encrypt().
 * @param {string|null} pdk - The PDK that decrypted the seed envelope
 *   (per-user salt or legacy fixed salt). When null, nothing is written.
 * @param {string} seed - The recovery seed (for the hash token).
 * @returns {Promise<void>}
 */
export async function storePassphraseTokens(storage, crypto, pdk, seed) {
  if (!pdk) return;
  await storage.set(PASSPHRASE_HASH_KEY, crypto.sha256(pdk + ':' + seed));
  await storage.set(PDK_TOKEN_KEY, crypto.encrypt(VERIFY_TOKEN, pdk));
}
