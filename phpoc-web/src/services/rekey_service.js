/**
 * RekeyService — C-2 Full Seed Replacement (re-key) for phpoc-web.
 *
 * The only operation that nullifies a leaked/compromised recovery seed:
 * mint a fresh 32-byte CSPRNG seed → derive a new Master Key → re-encrypt +
 * re-seal the entire local ledger chain under the new MK → rewrite the
 * genesis recovery-seed + identity-secret fallback → re-encrypt the
 * passphrase tokens + device cookie → rotate the cookie specifier → push the
 * rewritten chain to remote (when a sync is wired).
 *
 * Design (option (a), PHPSPEC §2.3):
 *   - `deriveMasterKey(newSeed)` returns the raw base64-decoded 32 seed bytes
 *     as hex → the new seed's raw bytes become the new Master Key.
 *   - `key_version` is NOT bumped (option (a) parity with Flutter/Python hard
 *     rotate). No new block fields are introduced.
 *   - The identity secret is device-scoped and INDEPENDENT of the MK: it is
 *     preserved across re-key, and every block's `identity_seal` is re-signed
 *     over the new block hash with the SAME identity secret (via crypto.sign).
 *
 * Web-specific deltas (vs Flutter/Python):
 *   - Single source of truth for the seed: the genesis `recovery_seed_enc`
 *     envelope (SR-03). The raw `phpoc_seed` key is no longer read or written.
 *     The two passphrase tokens (`phpoc_passphrase_hash`, `phpoc_pdk_token`)
 *     and the genesis envelope are all rewritten.
 *   - Entry `hash` is ciphertext-bound on web (computeEntryHash hashes the
 *     encrypted data dict), so every entry hash is recomputed after re-encrypt.
 *     `content_hash` is plaintext-bound and carried through unchanged.
 *
 * Seal inputs follow the ADR-029/029a closed whitelist (`seal_fields.js`);
 * `identity`, `identity_seal`, hash keys, `format_version`, and `key_version`
 * are never seal inputs.
 */

import { computeSeal } from '../ledger/seal_fields.js';
import { computeEntryHash, getBlockHash } from '../ledger/utils.js';
import { candidatePdks, preferredPdk, identityPubKeyFromGenesis, PBKDF2_ITERATIONS } from '../crypto/pdk.js';
import { recoverSeedFromGenesis } from '../crypto/seed_vault.js';
import {
  PASSPHRASE_HASH_KEY,
  PDK_TOKEN_KEY,
  VERIFY_TOKEN,
  storePassphraseTokens,
} from '../crypto/passphrase_tokens.js';

// ── Storage keys (web contract) ────────────────────────────────────────────
const IDENTITY_SECRET_KEY = 'phpoc_identity_secret';
const BLOCKS_KEY = 'ledger:blocks';
const COMMONPLACE_BLOCKS_KEY = 'commonplace:blocks';
const COOKIE_KEY = 'cookie';
const REKEYED_KEY = 'phpoc_rekeyed';
const BACKUP_KEY = 'phpoc_rekey_backup';

/** Return the hash key of a block irrespective of its type. */
function hashKeyFor(block) {
  if (block.block_hash !== undefined) return 'block_hash';
  if (block.day_hash !== undefined) return 'day_hash';
  if (block.month_hash !== undefined) return 'month_hash';
  return 'year_hash';
}

export class RekeyService {
  /**
   * @param {object} deps
   * @param {object} deps.crypto - CryptoService-like (encrypt/decrypt/seal/sign/
   *        sha256/deriveMasterKey/derivePdk/generateSeed/generateDeviceSpecifier).
   * @param {import('../sync/storage.js').StorageBackend} deps.storage - Key-value store.
   * @param {object|null} [deps.sync] - Optional SyncService with `pushLedgerBlocks`.
   * @param {object|null} [deps.ledgerExport] - Optional ledger export helper.
   */
  constructor({ crypto, storage, sync = null, ledgerExport = null }) {
    this.crypto = crypto;
    this.storage = storage;
    this.sync = sync || null;
    this.ledgerExport = ledgerExport || null;
    this._lastNewSeed = null;
    this._revealPending = false;
  }

  /**
   * Mint a fresh 32-byte recovery seed (base64, 44 chars), guaranteed to
   * differ from `currentSeed`.
   * @param {string|null} [currentSeed=null]
   * @returns {string} base64-encoded 44-character seed.
   */
  mintNewSeed(currentSeed = null) {
    let seed = this.crypto.generateSeed();
    while (currentSeed && seed === currentSeed) {
      seed = this.crypto.generateSeed();
    }
    return seed;
  }

  /**
   * Deterministic fingerprint of a seed (SHA-256 hex, 64 chars) for drift
   * detection and double-run guards.
   * @param {string} seed - base64 recovery seed.
   * @returns {string}
   */
  seedFingerprint(seed) {
    return this.crypto.sha256(seed);
  }

  /**
   * Snapshot the current chain (blocks array) as a JSON string.
   * @returns {Promise<string>}
   */
  async preflightSnapshot() {
    const blocks = (await this.storage.get(BLOCKS_KEY)) || [];
    return JSON.stringify(blocks);
  }

  /**
   * Write a recovery backup (blocks + seed) before any mutation, and return
   * the backup key + the full snapshot.
   * @param {string} seed - The recovered old seed to back up (SR-03: no
   *   longer read from the raw `phpoc_seed` key).
   * @returns {Promise<{backupKey: string, snapshot: string}>}
   */
  async preflightSnapshotAndWrite(seed) {
    const blocks = (await this.storage.get(BLOCKS_KEY)) || [];
    const backup = {
      version: 1,
      taken_at: Date.now(),
      blocks,
      seed,
    };
    const backupKey = `${BACKUP_KEY}:${Date.now()}`;
    await this.storage.set(backupKey, backup);
    return { backupKey, snapshot: JSON.stringify(backup) };
  }

  /**
   * Whether a re-key marker already exists (prevents double-run).
   * @returns {Promise<boolean>}
   */
  async hasRekeyed() {
    return !!(await this.storage.get(REKEYED_KEY));
  }

  /**
   * Two-step seed reveal, step 1: never leaks the raw seed; only marks that a
   * reveal is pending. The raw seed is surfaced solely via confirmReveal().
   * @returns {Promise<null>}
   */
  async revealSecretStep1() {
    this._revealPending = true;
    return null;
  }

  /**
   * Two-step seed reveal, step 2: returns the one-time new seed, only if
   * step 1 was invoked first.
   * @returns {string|null}
   */
  confirmReveal() {
    if (!this._revealPending) return null;
    this._revealPending = false;
    return this._lastNewSeed || null;
  }

  /**
   * Verify the current passphrase against the stored verification tokens
   * (fast sha256(PDK:seed) hash, then the PDK-encrypted token fallback).
   * Tries the per-user-salt PDK first, then the legacy fixed salt.
   * @private
   */
  async _verifyPassphrase(passphrase, seed, identityPubKey = null) {
    if (!passphrase) return false;

    const storedHash = await this.storage.get(PASSPHRASE_HASH_KEY);
    const pdkToken = await this.storage.get(PDK_TOKEN_KEY);
    if (!storedHash && !pdkToken) {
      // No token stored — cannot verify (legacy ledger); allow through.
      return true;
    }

    for (const pdk of candidatePdks(this.crypto, passphrase, PBKDF2_ITERATIONS, identityPubKey)) {
      if (storedHash && this.crypto.sha256(pdk + ':' + seed) === storedHash) {
        return true;
      }
      if (pdkToken) {
        try {
          if (this.crypto.decrypt(pdkToken, pdk) === VERIFY_TOKEN) {
            return true;
          }
        } catch {
          // wrong key — try the next candidate
        }
      }
    }
    return false;
  }

  /** Rotate the device-cookie specifier so old-MK sessions re-auth. @private */
  async _rotateDeviceCookie() {
    const cookie = await this.storage.get(COOKIE_KEY);
    if (!cookie || typeof cookie !== 'object') return;
    cookie.device_specifier = this.crypto.generateDeviceSpecifier();
    cookie.creation_time = Date.now();
    await this.storage.set(COOKIE_KEY, cookie);
  }

  /** Recover the device-scoped identity secret (key-independent). @private */
  async _recoverIdentitySecret(blocks, oldMk) {
    const stored = await this.storage.get(IDENTITY_SECRET_KEY);
    if (stored) return stored;
    const genesis = blocks[0];
    if (genesis && genesis.identity && genesis.identity.identity_secret_enc_fallback) {
      return this.crypto.decrypt(genesis.identity.identity_secret_enc_fallback, oldMk);
    }
    return null;
  }

  /**
   * Shared in-memory chain-rewrite engine (Phase 4 refactor): re-encrypt every
   * entry `_enc` under the new MK, recompute ciphertext-bound entry hashes,
   * cascade `prev_hash`, re-seal via the ADR-029a whitelist, and re-sign the
   * device-scoped identity seal — for either the ledger or the Commonplace
   * chain. The two callers differ only in genesis identity shape and identity
   * seal algorithm, captured by `chainKind`.
   *
   * Built fully in memory (D4 atomic swap) so a mid-loop throw (corrupt
   * ciphertext) leaves the persisted chain untouched.
   * @private
   * @returns {object[]|{rebuilt: object[], entries: number}}
   */
  _rebuildChain(blocks, { newSeed, oldMk, newMk, newPdk, identitySecret, chainKind, countEntries = false }) {
    const isCommonplace = chainKind === 'commonplace';
    const rebuilt = [];
    let entries = 0;

    for (let i = 0; i < blocks.length; i++) {
      const block = JSON.parse(JSON.stringify(blocks[i]));

      // Genesis: rewrite the seed envelope + identity-secret fallback under
      // the new key set. Ledger nests them under `block.identity`; Commonplace
      // (Slice 4) keeps a flattened top-level shape. identity_pub_key is
      // key-independent and preserved.
      if (isCommonplace) {
        if (block.type === 'commonplace_genesis') {
          if (block.recovery_seed_enc !== undefined) {
            block.recovery_seed_enc = this.crypto.encrypt(newSeed, newPdk);
          }
          if (identitySecret && block.identity_secret_enc_fallback !== undefined) {
            block.identity_secret_enc_fallback = this.crypto.encrypt(identitySecret, newMk);
          }
        }
      } else if (block.type === 'genesis' && block.identity) {
        block.identity.recovery_seed_enc = this.crypto.encrypt(newSeed, newPdk);
        if (identitySecret) {
          block.identity.identity_secret_enc_fallback = this.crypto.encrypt(identitySecret, newMk);
        }
      }

      // Re-encrypt every entry `_enc` field (old MK → new MK) and recompute
      // the ciphertext-bound entry hash. content_hash (plaintext) is invariant.
      if (Array.isArray(block.entries)) {
        for (const entry of block.entries) {
          if (!entry || !entry.data) continue;
          const data = entry.data;
          let reencrypted = false;
          for (const [key, value] of Object.entries(data)) {
            if (key.endsWith('_enc') && value !== null && value !== undefined && value !== '') {
              const plain = this.crypto.decrypt(value, oldMk);
              data[key] = this.crypto.encrypt(plain, newMk);
              reencrypted = true;
            }
          }
          if (reencrypted) entries++;
          entry.hash = computeEntryHash(data, this.crypto);
        }
      }

      // Cascade prev_hash (genesis keeps the all-zero anchor).
      if (i > 0) {
        block.prev_hash = getBlockHash(rebuilt[i - 1]);
      }

      // Re-seal under the new MK + re-sign the identity seal. Ledger always
      // uses `crypto.sign`; Commonplace prefers `mac` (MockCrypto) and falls
      // back to `sign` (WASM) for byte-parity with the ledger path.
      const hashKey = hashKeyFor(block);
      block[hashKey] = computeSeal(block, this.crypto, newMk);
      if (isCommonplace) {
        if (identitySecret && block.identity_seal !== undefined) {
          if (typeof this.crypto.mac === 'function') {
            block.identity_seal = this.crypto.mac(block[hashKey], identitySecret);
          } else if (typeof this.crypto.sign === 'function') {
            block.identity_seal = this.crypto.sign(block[hashKey], identitySecret);
          }
        }
      } else if (identitySecret && block.identity_seal) {
        block.identity_seal = this.crypto.sign(block[hashKey], identitySecret);
      }

      rebuilt.push(block);
    }

    return countEntries ? { rebuilt, entries } : rebuilt;
  }

  /**
   * Re-encrypt + re-seal the ledger chain under the new key set.
   * @private
   */
  _rebuildBlocks(blocks, opts) {
    return this._rebuildChain(blocks, { ...opts, chainKind: 'ledger' });
  }

  /**
   * Re-encrypt + re-seal the Commonplace chain under the new key set (Slice 4
   * additive; flattened genesis identity shape). Returns the entry re-encrypt
   * count for the R6 abort/rollback accounting.
   * @private
   * @returns {{rebuilt: object[], entries: number}}
   */
  _rebuildCommonplaceBlocks(blocks, opts) {
    return this._rebuildChain(blocks, { ...opts, chainKind: 'commonplace', countEntries: true });
  }

  /**
   * Rewrite the stored seed + passphrase tokens under the new key set (R5).
   * @private
   */
  async _persistNewKeySet(newSeed, newPdk) {
    await storePassphraseTokens(this.storage, this.crypto, newPdk, newSeed);
  }

  /** Persist the one-time re-key marker (B4 double-run guard). @private */
  async _recordRekeyMarker(newSeed) {
    await this.storage.set(REKEYED_KEY, {
      seed_fingerprint: this.seedFingerprint(newSeed),
      rekeyed_at: Date.now(),
    });
  }

  /**
   * Push the rewritten chain (full replace) when a sync is wired.
   * @returns {Promise<boolean>} true when a push was issued.
   * @private
   */
  async _pushRewrittenChain() {
    if (this.sync && typeof this.sync.pushLedgerBlocks === 'function') {
      await this.sync.pushLedgerBlocks({ forceAll: true });
      return true;
    }
    return false;
  }

  /**
   * Re-key the entire ledger under a freshly-minted seed (option (a)).
   *
   * @param {object} args
   * @param {string} args.oldPassphrase - Current passphrase (two-secret gate).
   * @param {string} args.newPassphrase - New passphrase for the new seed envelope.
   * @param {string} [args.newSeed] - Optional pre-minted seed (minted if omitted).
   * @returns {Promise<{newSeed: string, newMasterKey: string, backupKey: string,
   *   remotePushed: boolean, seedFingerprint: string}>}
   */
  async rekey({ oldPassphrase, newPassphrase, newSeed } = {}) {
    // B3: refuse to double-run once a re-key marker exists.
    if (await this.hasRekeyed()) {
      throw new Error('Ledger already re-keyed — refusing to double-run.');
    }

    // R1 gate: an unlocked session (cached MK) is required.
    const oldMk = this.crypto.getMasterKey();
    if (!oldMk) {
      throw new Error('Session not unlocked — unlock before re-keying.');
    }

    const blocks = (await this.storage.get(BLOCKS_KEY)) || [];
    if (!Array.isArray(blocks) || blocks.length === 0) {
      throw new Error('No ledger chain to re-key.');
    }

    // SR-03: recover the OLD seed from the genesis envelope. Fail-closed — a
    // wrong passphrase ⇒ wrong PDK ⇒ decrypt() throws "Incorrect passphrase.".
    let oldSeed;
    try {
      ({ seed: oldSeed } = recoverSeedFromGenesis(
        this.crypto,
        oldPassphrase,
        blocks[0],
        PBKDF2_ITERATIONS,
      ));
    } catch (err) {
      if (err.message === 'No recovery seed envelope found. The ledger may be corrupted.') {
        throw new Error('No stored recovery seed — cannot re-key.');
      }
      throw err;
    }

    // SR-04: per-user salt comes from the genesis identity_pub_key (when present).
    const identityPubKey = identityPubKeyFromGenesis(blocks[0]);

    // Two-secret gate: verify the current passphrase (per-user salt first).
    if (!(await this._verifyPassphrase(oldPassphrase, oldSeed, identityPubKey))) {
      throw new Error('Incorrect passphrase.');
    }

    // Identity secret is device-scoped and key-independent — preserve it.
    const identitySecret = await this._recoverIdentitySecret(blocks, oldMk);

    // D5: backup before any write (carries the recovered OLD seed, not raw
    // `phpoc_seed`).
    const { backupKey } = await this.preflightSnapshotAndWrite(oldSeed);

    // R3/R4: fresh seed + new key set.
    const newSeedValue = newSeed || this.mintNewSeed(oldSeed);
    const newMk = this.crypto.deriveMasterKey(newSeedValue);
    // SR-04: encrypt the new seed envelope with the per-user-salt PDK when a
    // pub key is present; else fall back to the legacy fixed salt.
    const newPdk = preferredPdk(this.crypto, newPassphrase, PBKDF2_ITERATIONS, identityPubKey);

    // Re-encrypt + re-seal the whole chain in memory (D4 atomic swap).
    const newBlocks = this._rebuildBlocks(blocks, {
      newSeed: newSeedValue,
      oldMk,
      newMk,
      newPdk,
      identitySecret,
    });

    // Slice 4: re-encrypt + re-seal the Commonplace chain in memory too, so a
    // Commonplace re-encrypt failure aborts BEFORE any local write (R6).
    const cpBlocks = (await this.storage.get(COMMONPLACE_BLOCKS_KEY)) || [];
    let newCpBlocks = null;
    let commonplaceBlocksReencrypted = 0;
    let commonplaceEntriesReencrypted = 0;
    if (Array.isArray(cpBlocks) && cpBlocks.length > 0) {
      const cp = this._rebuildCommonplaceBlocks(cpBlocks, {
        newSeed: newSeedValue,
        oldMk,
        newMk,
        newPdk,
        identitySecret,
      });
      newCpBlocks = cp.rebuilt;
      commonplaceBlocksReencrypted = cp.rebuilt.length;
      commonplaceEntriesReencrypted = cp.entries;
    }

    // D4: single atomic local write (ledger, then Commonplace).
    await this.storage.set(BLOCKS_KEY, newBlocks);
    if (newCpBlocks !== null) {
      await this.storage.set(COMMONPLACE_BLOCKS_KEY, newCpBlocks);
    }

    // R5: rewrite seed + passphrase tokens, and persist the B4 marker.
    await this._persistNewKeySet(newSeedValue, newPdk);
    await this._recordRekeyMarker(newSeedValue);

    // P3: rotate the device cookie specifier.
    await this._rotateDeviceCookie();

    // P1: push the rewritten chain (full replace) when a sync is wired.
    const remotePushed = await this._pushRewrittenChain();

    // P6: the live key set is now the NEW MK (old MK retired).
    this.crypto.setMasterKey(newMk);
    this._lastNewSeed = newSeedValue;

    return {
      newSeed: newSeedValue,
      newMasterKey: newMk,
      backupKey,
      remotePushed,
      seedFingerprint: this.seedFingerprint(newSeedValue),
      commonplaceBlocksReencrypted,
      commonplaceEntriesReencrypted,
    };
  }
}
