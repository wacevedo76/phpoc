/**
 * pdk.js — Shared per-user-salt PDK helpers (SR-04).
 *
 * Consolidates the duplicated "candidate PDK" + "identity pub key from genesis"
 * logic previously copied across re-auth, export auth, and re-key. All helpers
 * are pure (no I/O) and fall back to the legacy fixed "session-salt" PDK when
 * no identity pub key is available (pre-migration ledgers).
 */

/** PBKDF2-HMAC-SHA256 iterations per OWASP 2026 (ADR-004). */
export const PBKDF2_ITERATIONS = 600000;

/**
 * Extract the identity public key from a genesis block (SR-04 per-user salt).
 *
 * The key is nested under `block.identity.identity_pub_key` in the canonical
 * wire format (PHPSPEC §4).
 *
 * @param {object|null|undefined} genesisBlock - Genesis block object.
 * @returns {string|null} 64-char hex identity public key, or null.
 */
export function identityPubKeyFromGenesis(genesisBlock) {
  if (genesisBlock && genesisBlock.identity && genesisBlock.identity.identity_pub_key) {
    return genesisBlock.identity.identity_pub_key;
  }
  return null;
}

/**
 * Candidate PDKs to try, in order: per-user salt (SR-04 canonical) first,
 * then the legacy fixed "session-salt" PDK for pre-migration ledgers.
 *
 * @param {object} crypto - CryptoService-like with derivePdkSalt/derivePdkWithSalt/derivePdk.
 * @param {string} passphrase
 * @param {number} iterations - PBKDF2 iterations (600000 standard / 100000 legacy).
 * @param {string|null} identityPubKey
 * @returns {string[]} 0–2 candidate PDKs (hex).
 */
export function candidatePdks(crypto, passphrase, iterations, identityPubKey) {
  const out = [];
  if (identityPubKey &&
      typeof crypto.derivePdkSalt === 'function' &&
      typeof crypto.derivePdkWithSalt === 'function') {
    try {
      const salt = crypto.derivePdkSalt(identityPubKey);
      out.push(crypto.derivePdkWithSalt(passphrase, salt, iterations));
    } catch {
      // malformed pub key / missing binding — fall through to fixed salt
    }
  }
  if (typeof crypto.derivePdk === 'function') {
    try {
      out.push(crypto.derivePdk(passphrase, iterations));
    } catch {
      // no candidate available
    }
  }
  return out;
}

/**
 * Preferred PDK for writing a new seed envelope / refreshing verification
 * tokens: the per-user-salt PDK when available, otherwise the legacy
 * fixed-salt PDK.
 *
 * @returns {string|null} Preferred PDK, or null if none could be derived.
 */
export function preferredPdk(crypto, passphrase, iterations, identityPubKey) {
  return candidatePdks(crypto, passphrase, iterations, identityPubKey)[0] || null;
}
