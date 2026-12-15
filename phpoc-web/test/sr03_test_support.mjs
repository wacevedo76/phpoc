/**
 * sr03_test_support.mjs — shared fixtures for the SR-03 (web must not store
 * the raw recovery seed under `phpoc_seed`) Phase 2 RED tests.
 *
 * KeyedMockCrypto: encrypt/decrypt are KEYED — ciphertext is prefixed with
 * sha256(key) — so a wrong key/PDK makes decrypt() throw, mirroring the real
 * WASM AES-GCM auth-tag fail-closed behavior. This is what lets the SR-03
 * wrong-passphrase assertions actually exercise the fail-closed path instead
 * of trivially returning plaintext (the existing test/mock_crypto.mjs
 * decrypt() returns plaintext regardless of key).
 */

import { createHash } from 'crypto';

export const PBKDF2_ITERATIONS = 600000;

export function sha256(data) {
  const s = typeof data === 'string' ? data : JSON.stringify(data);
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

export class KeyedMockCrypto {
  constructor() {
    this._mk = null;
    /** @type {number} authenticate() call count (for export bypass tests). */
    this.authCalls = 0;
    /** @type {string[]} passphrases passed to authenticate(). */
    this.authPassphrases = [];
  }

  getMasterKey() { return this._mk; }
  setMasterKey(k) { this._mk = k; }
  hasMasterKey() { return this._mk !== null; }
  clearMasterKey() { this._mk = null; }

  sha256(data) { return sha256(data); }

  // ── key derivation (deterministic, passphrase-sensitive) ──────────
  derivePdkSalt(identityPubKeyHex) {
    if (typeof identityPubKeyHex !== 'string' || !identityPubKeyHex.trim()) {
      throw new Error('identity_pub_key is required for per-user salt derivation.');
    }
    return sha256(identityPubKeyHex.trim()).substring(0, 32);
  }
  derivePdkWithSalt(passphrase, saltHex, iterations) {
    return sha256(`pdk-salt:${passphrase}:${saltHex}:${iterations}`);
  }
  derivePdk(passphrase, iterations) {
    return sha256(`pdk-fixed:${passphrase}:${iterations}`);
  }
  deriveMasterKey(seed) {
    return sha256(`mk:${seed}`);
  }
  authenticate(passphrase, seed, iterations) {
    this.authCalls++;
    this.authPassphrases.push(passphrase);
    // Matches the real WASM `authenticate`: derives MK from seed (passphrase is
    // only used to build/verify the passphrase-hash token).
    return this.deriveMasterKey(seed);
  }
  generateSeed() {
    const buf = Buffer.alloc(32);
    for (let i = 0; i < 32; i++) buf[i] = (i + 1) % 256;
    return buf.toString('base64');
  }
  generateDeviceSpecifier() {
    return 'device-spec-' + Math.random().toString(36).slice(2, 10);
  }

  // ── keyed encrypt / decrypt (fail-closed) ─────────────────────────
  encrypt(plaintext, keyHex) {
    return `kenc:${sha256(keyHex)}:${plaintext}`;
  }
  decrypt(ciphertextHex, keyHex) {
    const prefix = `kenc:${sha256(keyHex)}:`;
    if (typeof ciphertextHex !== 'string' || !ciphertextHex.startsWith(prefix)) {
      throw new Error('decrypt: auth tag mismatch');
    }
    return ciphertextHex.slice(prefix.length);
  }

  // ── seal / sign (deterministic) ───────────────────────────────────
  seal(data, keyHex) { return sha256(data + ':' + keyHex); }
  verifySeal(data, sealHex, keyHex) { return this.seal(data, keyHex) === sealHex; }
  mac(data, secretHex) { return sha256('mac:' + data + ':' + secretHex); }
  sign(data, secretHex) { return sha256('sign:' + data + ':' + secretHex); }
  verifySignature(data, sigHex, secretHex) { return this.sign(data, secretHex) === sigHex; }
}

/**
 * Build a genesis block whose identity.recovery_seed_enc holds `seed` encrypted
 * under the PDK for `passphrase`. Mirrors buildGenesisBlock() in
 * src/ledger/chain.js.
 *
 * @param {object} args
 * @param {string} args.seed
 * @param {string} args.passphrase
 * @param {string|null} [args.identityPubKey]  per-user salt pub key (default: derived)
 * @param {object} args.crypto
 * @param {boolean} [args.fixedSalt]  encrypt the envelope with the legacy fixed-salt PDK
 * @param {boolean} [args.omitEnvelope]  omit identity.recovery_seed_enc entirely
 * @returns {{type:string, identity:object, entries:[]}}
 */
export function buildGenesisEnvelope({
  seed,
  passphrase,
  identityPubKey = null,
  crypto,
  fixedSalt = false,
  omitEnvelope = false,
}) {
  const pubKey = identityPubKey || sha256('identity-secret').substring(0, 64);
  const pdk = fixedSalt
    ? crypto.derivePdk(passphrase, PBKDF2_ITERATIONS)
    : crypto.derivePdkWithSalt(passphrase, crypto.derivePdkSalt(pubKey), PBKDF2_ITERATIONS);
  const identity = { identity_pub_key: pubKey };
  if (!omitEnvelope) {
    identity.recovery_seed_enc = crypto.encrypt(seed, pdk);
  }
  return {
    type: 'genesis',
    day_index: 0,
    date: '2026-12-15',
    identity,
    entries: [],
    prev_hash: '0'.repeat(64),
    day_hash: sha256('genesis-day'),
  };
}

/** A minimal in-memory storage backend (Map-backed) for RED tests. */
export class MemoryStorage {
  constructor(initial = {}) {
    this.data = new Map(Object.entries(initial));
    /** @type {string[]} every key ever read, in order (for no-raw-seed asserts). */
    this.reads = [];
    /** @type {string[]} every key ever written, in order. */
    this.writes = [];
  }
  async get(key) {
    this.reads.push(key);
    return this.data.has(key) ? this.data.get(key) : null;
  }
  async set(key, value) {
    this.writes.push(key);
    this.data.set(key, value);
  }
  async delete(key) {
    this.data.delete(key);
  }
  async clear() {
    this.data.clear();
  }
  /** Whether any read/write touched the raw-seed key. */
  touchedRawSeedKey() {
    return this.reads.includes('phpoc_seed') || this.writes.includes('phpoc_seed');
  }
}
