/**
 * sr04_pdk_salt_divergence_test.mjs — SR-04 PDK Salt Divergence, Phase 2 (RED).
 *
 * Asserts the per-user-salt contract from
 * docs/planning/SR04_PDK_SALT_DIVERGENCE_PHASE1.md for phpoc-web.
 *
 * Cross-client contract:
 *   salt = SHA-256(identity_pub_key hex STRING, UTF-8)[:16]   (16 bytes)
 *   PDK  = PBKDF2-HMAC-SHA256(passphrase, salt, 600_000, 32)  (legacy 100_000)
 *
 * The Python client (security/auth.py) is the reference and already does this.
 * Web is RED because `CryptoService` has no `derivePdkSalt`/`derivePdkWithSalt`
 * and the auth/genesis/rekey/export paths still use the fixed "session-salt".
 *
 * Run individually (do NOT run `node --test` over the whole test/ dir):
 *   node --test test/sr04_pdk_salt_divergence_test.mjs
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, pbkdf2Sync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { LedgerChain } from '../src/ledger/chain.js';
import { MemoryBackend } from '../src/sync/storage.js';
import { performReauth } from '../src/sync/reauth.js';
import { exportWithAuth } from '../src/services/export_auth.js';
import { RekeyService } from '../src/services/rekey_service.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ── Golden vectors (Phase 1) ────────────────────────────────────────────────
const PUB_KEY = '9a2db2e2e7c0a2f3e4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7';
const PASSPHRASE = 'correct horse battery staple';
const SALT_HEX = '9232354e851f7db6627e264442b4b88d';
const PDK_HEX = 'ce7186deb63fe6d1d6cb6cfd8f5e03b2caa11173a641508e5fd678f30376a469';
const FIXED_PDK_HEX = '5d9acc361b2b22172564f6bd9f4e686aaf08a72afa6a840a10f16101fbea6c5b';
const LEGACY_PDK_HEX = '31f0788529c8e5fd11431454d3b39bc893bab7c769111a30fb74b849e49011bd';
const SEED = 'QkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkI='; // 32×0x42
const MK = '42'.repeat(32);

// ── Node-side reference (matches Python hashlib / Rust pbkdf2) ──────────────
const refSalt = (pubKey) =>
  createHash('sha256').update(pubKey, 'utf8').digest().subarray(0, 16);
const refPdk = (passphrase, salt, iters) =>
  pbkdf2Sync(passphrase, salt, iters, 32, 'sha256').toString('hex');
const refSha256 = (data) => createHash('sha256').update(data, 'utf8').digest('hex');

/** Load the real WASM CryptoService (singleton; initSync, no fetch). */
async function loadCrypto() {
  const { CryptoService } = await import('../src/crypto/index.js');
  const wasmBytes = readFileSync(
    path.join(__dirname, '../src/crypto/wasm/phpoc_crypto_core_bg.wasm'),
  );
  return CryptoService.create({ wasmModule: wasmBytes });
}

const crypto = await loadCrypto();

// ── Mock crypto for pure-logic wiring tests (reauth / export / rekey) ──────
function makeMockCrypto() {
  return {
    // fixed-salt (legacy) path
    derivePdk: (passphrase, iterations) => `fixed:${passphrase}`,
    // per-user path (post-fix)
    derivePdkSalt: (pubKey) =>
      pubKey === PUB_KEY ? SALT_HEX : refSalt(pubKey).toString('hex'),
    derivePdkWithSalt: (passphrase, saltHex, iterations) =>
      `peruser:${passphrase}:${saltHex}`,
    identityPubKey: () => PUB_KEY,
    sha256: (data) => refSha256(data),
    authenticate: (passphrase, seed, iterations) => MK,
    getMasterKey: () => MK,
    setMasterKey: () => {},
    clearMasterKey: () => {},
    hasMasterKey: () => true,
    encrypt: (plain, key) => `enc::${key}::${plain}`,
    decrypt: (cipher, key) => {
      const parts = String(cipher).split('::');
      if (parts.length !== 3 || parts[0] !== 'enc') throw new Error('bad ciphertext');
      if (parts[1] !== key) throw new Error('wrong key');
      return parts[2];
    },
    generateSeed: () => 'ISEhISEhISEhISEhISEhISEhISEhISEhISEhISEhISE=',
    deriveMasterKey: (seed) => '21'.repeat(32),
    generateDeviceSpecifier: () => 'spec-1234',
    seal: (data, key) => 'ab'.repeat(32),
    mac: (data, secret) => 'cd'.repeat(32),
    sign: (data, secret) => 'ef'.repeat(32),
  };
}

// ══════════════════════════════════════════════════════════════════════

describe('SR-04 Group A — CryptoService.derivePdkSalt', () => {
  test('A1: derivePdkSalt exists and returns 32-char lowercase hex', () => {
    assert.equal(typeof crypto.derivePdkSalt, 'function',
      'CryptoService.derivePdkSalt is not implemented (Phase 3).');
    const salt = crypto.derivePdkSalt(PUB_KEY);
    assert.equal(typeof salt, 'string');
    assert.match(salt, /^[0-9a-f]{32}$/);
  });

  test('A5: golden pub key → golden salt', () => {
    assert.equal(crypto.derivePdkSalt(PUB_KEY), SALT_HEX);
  });

  test('A6a: empty/undefined pub key throws', () => {
    assert.throws(() => crypto.derivePdkSalt(''), /pub key/i);
    assert.throws(() => crypto.derivePdkSalt(undefined), /pub key/i);
  });

  test('A6b: non-hex pub key throws', () => {
    assert.throws(() => crypto.derivePdkSalt('zz'.repeat(32)), /hex|pub key/i);
    assert.throws(() => crypto.derivePdkSalt('not-hex'), /hex|pub key/i);
  });
});

describe('SR-04 Group B — CryptoService.derivePdkWithSalt', () => {
  test('B1: derivePdkWithSalt exists and returns 64-char hex', () => {
    assert.equal(typeof crypto.derivePdkWithSalt, 'function',
      'CryptoService.derivePdkWithSalt is not implemented (Phase 3).');
    const pdk = crypto.derivePdkWithSalt(PASSPHRASE, SALT_HEX, 600000);
    assert.match(pdk, /^[0-9a-f]{64}$/);
  });

  test('B3: golden passphrase + salt + 600K → golden PDK', () => {
    assert.equal(crypto.derivePdkWithSalt(PASSPHRASE, SALT_HEX, 600000), PDK_HEX);
  });

  test('B4: legacy 100K iteration variant → golden legacy PDK', () => {
    assert.equal(crypto.derivePdkWithSalt(PASSPHRASE, SALT_HEX, 100000), LEGACY_PDK_HEX);
  });

  test('B5: per-user-salt PDK differs from fixed-salt PDK', () => {
    const perUser = crypto.derivePdkWithSalt(PASSPHRASE, SALT_HEX, 600000);
    const fixed = crypto.derivePdk(PASSPHRASE, 600000);
    assert.equal(fixed, FIXED_PDK_HEX);
    assert.notEqual(perUser, fixed);
  });

  test('B6: wrong salt length throws', () => {
    assert.equal(typeof crypto.derivePdkWithSalt, 'function',
      'CryptoService.derivePdkWithSalt is not implemented (Phase 3).');
    assert.throws(() => crypto.derivePdkWithSalt(PASSPHRASE, '00'.repeat(8), 600000),
      /salt|length|16/i);
  });

  test('B7: non-hex salt throws', () => {
    assert.equal(typeof crypto.derivePdkWithSalt, 'function',
      'CryptoService.derivePdkWithSalt is not implemented (Phase 3).');
    assert.throws(() => crypto.derivePdkWithSalt(PASSPHRASE, 'zz'.repeat(16), 600000),
      /salt|hex/i);
  });
});

describe('SR-04 Group E — golden vectors + roundtrip', () => {
  test('E6: salt + PDK golden vectors match Python reference', () => {
    assert.equal(refSalt(PUB_KEY).toString('hex'), SALT_HEX);
    assert.equal(refPdk(PASSPHRASE, refSalt(PUB_KEY), 600000), PDK_HEX);
    assert.equal(refPdk(PASSPHRASE, refSalt(PUB_KEY), 100000), LEGACY_PDK_HEX);
  });

  test('E3: seed encrypts/decrypts under the per-user PDK (self roundtrip)', () => {
    const enc = crypto.encrypt(SEED, PDK_HEX);
    assert.equal(crypto.decrypt(enc, PDK_HEX), SEED);
  });
});

describe('SR-04 Group C — wiring', () => {
  test('C2: chain.js genesis recovery_seed_enc decrypts with per-user-salt PDK', async () => {
    const mock = makeMockCrypto();
    const store = new MemoryBackend();
    const chain = new LedgerChain(mock, store, MK);
    const genesis = await chain.buildGenesisBlock({
      username: 'tester',
      email: 'tester@example.com',
      passphrase: PASSPHRASE,
      seed: SEED,
    });

    // Post-fix contract: derivePdkWithSalt(passphrase, derivePdkSalt(pubKey), 600000).
    const pdk = `peruser:${PASSPHRASE}:${SALT_HEX}`;
    // RED: currently encrypted with fixed "session-salt" PDK, so decrypt fails.
    assert.equal(mock.decrypt(genesis.identity.recovery_seed_enc, pdk), SEED);
  });

  test('C4: performReauth verifies the passphrase with the per-user salt', async () => {
    const cryptoMock = makeMockCrypto();
    const pdkPerUser = `peruser:${PASSPHRASE}:${SALT_HEX}`;
    const storage = {
      get: async (key) => {
        if (key === 'ledger:blocks') {
          return [{
            identity: {
              identity_pub_key: PUB_KEY,
              recovery_seed_enc: cryptoMock.encrypt(SEED, pdkPerUser),
            },
          }];
        }
        return null;
      },
      set: async () => {},
      delete: async () => {},
    };
    const sync = { _reconcileAndClaim: async () => 'READY' };

    const result = await performReauth(PASSPHRASE, storage, cryptoMock, sync);
    assert.equal(result.success, true);
  });

  test('C5: performReauth falls back to fixed salt when no pub key is stored', async () => {
    const cryptoMock = makeMockCrypto();
    const pdkFixed = `fixed:${PASSPHRASE}`;
    const storage = {
      get: async (key) => {
        if (key === 'ledger:blocks') {
          // Genesis envelope without identity_pub_key → fixed-salt PDK only.
          return [{
            identity: { recovery_seed_enc: cryptoMock.encrypt(SEED, pdkFixed) },
          }];
        }
        return null;
      },
      set: async () => {},
      delete: async () => {},
    };
    const sync = { _reconcileAndClaim: async () => 'READY' };

    const result = await performReauth(PASSPHRASE, storage, cryptoMock, sync);
    assert.equal(result.success, true);
  });

  test('C6: exportWithAuth verifies the passphrase with the per-user salt', async () => {
    const cryptoMock = makeMockCrypto();
    const pdkPerUser = `peruser:${PASSPHRASE}:${SALT_HEX}`;
    const blocks = [{
      type: 'genesis',
      identity: {
        identity_pub_key: PUB_KEY,
        recovery_seed_enc: cryptoMock.encrypt(SEED, pdkPerUser),
      },
    }];
    const storage = {
      get: async (key) => {
        if (key === 'ledger:blocks') return blocks;
        return null;
      },
    };

    const { blob } = await exportWithAuth({
      crypto: cryptoMock,
      storage,
      passphrase: PASSPHRASE,
      blocks,
    });
    assert.ok(blob);
  });

  test('C3: rekey re-encrypts the genesis recovery seed under the per-user salt', async () => {
    const cryptoMock = makeMockCrypto();
    const oldPdk = `peruser:${PASSPHRASE}:${SALT_HEX}`;
    const newPassphrase = 'NewCorrectHorseBatteryStaple99!';
    const newSeed = 'ISEhISEhISEhISEhISEhISEhISEhISEhISEhISEhISE=';
    const identitySecret = 'ab'.repeat(32);
    const genesis = {
      type: 'genesis',
      identity: {
        recovery_seed_enc: `enc::fixed:${PASSPHRASE}::${SEED}`,
        identity_pub_key: PUB_KEY,
        identity_secret_enc_fallback: 'enc::oldMk::secret',
      },
      block_hash: 'ab'.repeat(32),
      identity_seal: 'ef'.repeat(32),
      entries: [],
    };
    const storage = {
      _map: new Map([
        ['phpoc_seed', SEED],
        ['phpoc_passphrase_hash', refSha256(`${oldPdk}:${SEED}`)],
        ['ledger:blocks', [genesis]],
        ['phpoc_identity_secret', identitySecret],
      ]),
      get: async (key) => storage._map.get(key) ?? null,
      set: async (key, val) => { storage._map.set(key, val); },
      delete: async (key) => { storage._map.delete(key); },
    };

    const svc = new RekeyService({ crypto: cryptoMock, storage });
    const result = await svc.rekey({ oldPassphrase: PASSPHRASE, newPassphrase });

    const blocks = await storage.get('ledger:blocks');
    const newGen = blocks[0];
    const newPdk = `peruser:${newPassphrase}:${SALT_HEX}`;
    assert.equal(cryptoMock.decrypt(newGen.identity.recovery_seed_enc, newPdk), newSeed);
    assert.equal(result.newSeed, newSeed);
  });
});
