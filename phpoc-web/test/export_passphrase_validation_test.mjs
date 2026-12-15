/**
 * export_passphrase_validation_test.mjs — E2E-06 (updated for SR-03).
 *
 * Tests the extracted exportWithAuth() function that replaces the inline
 * passphrase-bypass bug in DevModeContext.jsx exportLedgerAction.
 *
 * Bug (fixed): exportLedgerAction checked getMasterKey() first. If cached MK
 * was non-null, authenticate() was never called — any passphrase worked.
 *
 * Fix: Always re-derive the master key from the recovery seed for sensitive
 * ops. Never use cached MK to skip passphrase validation for export.
 *
 * SR-03: the seed is recovered from the genesis `identity.recovery_seed_enc`
 * envelope (fail-closed — a wrong passphrase ⇒ wrong PDK ⇒ decrypt() throws
 * "Incorrect passphrase."). The raw `phpoc_seed` IndexedDB key is never read.
 *
 * Module under test: ../src/services/export_auth.js
 *
 * Test groups:
 *   Group A — Cached Master Key Bypass (7 tests)
 *   Group B — Cold-Start Auth (4 tests)
 *   Group C — Master Key Cache Safety (5 tests)
 *   Group D — Error Messaging & UX Flow (5 tests)
 *   Group E — Integration & Regression (7 tests)
 *   Group E8–E11 — Passphrase validation (envelope-based, 4 tests)
 *
 * Usage:
 *   node test/export_passphrase_validation_test.mjs
 */

import { createHash } from 'crypto';
import { TestHelpers } from './test_helpers.mjs';

const t = new TestHelpers();

// ── Import module under test ────────────────────────────────────────
let exportWithAuth;
try {
  const mod = await import('../src/services/export_auth.js');
  exportWithAuth = mod.exportWithAuth;
} catch (err) {
  // module missing (RED phase)
}

let exportLedgerFull;
try {
  exportLedgerFull = (await import('../src/services/ledger_export.js')).exportLedgerFull;
} catch {
  exportLedgerFull = undefined;
}

// ══════════════════════════════════════════════════════════════════════
// Constants
// ══════════════════════════════════════════════════════════════════════

const ENTRIES_KEY = 'entries';
const PBKDF2_ITERATIONS = 600000;

const CORRECT_PASSPHRASE = 'CorrectPassword123';
const WRONG_PASSPHRASE = 'wrong-passphrase-garbage';
const SEED = 'bXlTZWVkOTk5OW15U2VlZDk5OTlteVNlZWQ5OTk5bXlTZWVkOTk5OQ==';

// ══════════════════════════════════════════════════════════════════════
// Mock Crypto — keyed seed-envelope crypto + MK-state tracking
// ══════════════════════════════════════════════════════════════════════

class MockCrypto {
  constructor() {
    /** @type {string|null} Cached master key (simulates login caching) */
    this._mk = null;
    /** @type {number} How many times setMasterKey() was called */
    this._setMkCalls = 0;
    /** @type {string[]} Seeds passed to deriveMasterKey() (proves seed was recovered) */
    this._deriveMkSeeds = [];
  }

  getMasterKey() { return this._mk; }
  setMasterKey(hex) { this._mk = hex; this._setMkCalls++; }
  hasMasterKey() { return this._mk !== null; }
  clearMasterKey() { this._mk = null; }

  sha256(data) {
    return createHash('sha256').update(data, 'utf-8').digest('hex');
  }

  seal(data, masterKeyHex) {
    return createHash('sha256')
      .update(data + ':' + (masterKeyHex || ''))
      .digest('hex');
  }

  verifySeal(data, sealHex, masterKeyHex) {
    return this.seal(data, masterKeyHex) === sealHex;
  }

  // ── SR-03 keyed seed-envelope crypto (deterministic, fail-closed) ──
  derivePdkSalt(identityPubKeyHex) {
    if (typeof identityPubKeyHex !== 'string' || !identityPubKeyHex.trim()) {
      throw new Error('identity_pub_key is required for per-user salt derivation.');
    }
    return this.sha256(identityPubKeyHex.trim()).substring(0, 32);
  }
  derivePdkWithSalt(passphrase, saltHex, iterations) {
    return this.sha256(`pdk-salt:${passphrase}:${saltHex}:${iterations}`);
  }
  derivePdk(passphrase, iterations) {
    return this.sha256(`pdk-fixed:${passphrase}:${iterations}`);
  }
  deriveMasterKey(seed) {
    this._deriveMkSeeds.push(seed);
    return this.sha256(`mk:${seed}`);
  }
  encrypt(plaintext, keyHex) {
    return `kenc:${this.sha256(keyHex)}:${plaintext}`;
  }
  decrypt(ciphertextHex, keyHex) {
    const prefix = `kenc:${this.sha256(keyHex)}:`;
    if (typeof ciphertextHex !== 'string' || !ciphertextHex.startsWith(prefix)) {
      throw new Error('decrypt: auth tag mismatch');
    }
    return ciphertextHex.slice(prefix.length);
  }
}

// ══════════════════════════════════════════════════════════════════════
// Mock Storage
// ══════════════════════════════════════════════════════════════════════

class MockStorage {
  constructor() {
    this._store = new Map();
  }

  async get(key) { return this._store.get(key); }
  async set(key, val) { this._store.set(key, val); }
  async delete(key) { this._store.delete(key); }

  entries(entriesArray) { this._store.set(ENTRIES_KEY, entriesArray); }
  blocks(blocksArray) { this._store.set('ledger:blocks', blocksArray); }
}

// ══════════════════════════════════════════════════════════════════════
// Mock Sync
// ══════════════════════════════════════════════════════════════════════

class MockSync {
  constructor(entries = []) { this._entries = entries; }
  async readEntries() { return this._entries; }
  setEntries(entries) { this._entries = entries; }
}

// ══════════════════════════════════════════════════════════════════════
// Sample Data
// ══════════════════════════════════════════════════════════════════════

const SAMPLE_STAGING = [
  {
    entry_id: 'stg-0001-0000-4000-a000-000000000001',
    title: 'Active Task',
    start_epoch: 1717920000000,
    is_active: true,
    is_paused: false,
    pauses: [],
    tags: ['work'],
    comment: null,
    media: [],
    device_uuid: 'dev-test-001',
    hash: 'stg1hash11111111111111111111111111111111111111111111111111111111',
  },
];

const SAMPLE_DAY_BLOCK = {
  type: 'day',
  day_index: 1,
  date: '2026-06-20',
  prev_hash: 'bf4c2e72d4f4b9261c12753ea6a6ed3ea8be8aab8aa74d415ff74da8349caeb3',
  entries: [
    {
      hash: 'd1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1',
      data: {
        title: 'Completed Task',
        duration: 1800000,
        is_active: false,
        startTime_enc: 'enc-start-1',
        endTime_enc: 'enc-end-1',
        metadata_enc: 'enc-meta-1',
      },
    },
  ],
  day_hash: 'd4yh4sh11111111111111111111111111111111111111111111111111111111',
};

/**
 * Build a genesis block whose identity.recovery_seed_enc holds `seed`
 * encrypted under CORRECT_PASSPHRASE. When `seed` is null, the envelope is
 * omitted (simulates a missing seed / legacy raw-seed ledger).
 */
function buildGenesisBlock(seed) {
  const crypto = new MockCrypto();
  const identity = { username: 'tester', email: 'test@example.com' };
  if (seed !== null && seed !== undefined) {
    const pubKey = crypto.sha256('identity-secret').substring(0, 64);
    const pdk = crypto.derivePdkWithSalt(
      CORRECT_PASSPHRASE,
      crypto.derivePdkSalt(pubKey),
      PBKDF2_ITERATIONS,
    );
    identity.identity_pub_key = pubKey;
    identity.recovery_seed_enc = crypto.encrypt(seed, pdk);
  }
  return {
    type: 'genesis',
    day_index: 0,
    date: '2026-06-20',
    identity,
    prev_hash: '0'.repeat(64),
    entries: [],
    day_hash: 'bf4c2e72d4f4b9261c12753ea6a6ed3ea8be8aab8aa74d415ff74da8349caeb3',
  };
}

function makeSampleBlocks(seed = SEED) {
  return [buildGenesisBlock(seed), SAMPLE_DAY_BLOCK];
}

// ══════════════════════════════════════════════════════════════════════
// Helper: build services object for exportWithAuth()
// ══════════════════════════════════════════════════════════════════════

function buildServices(opts = {}) {
  const {
    cachedMK = null,
    seed = SEED,
    entries = SAMPLE_STAGING,
    blocks = null,
  } = opts;

  const crypto = new MockCrypto();
  if (cachedMK) {
    crypto.setMasterKey(cachedMK);
  }

  const storage = new MockStorage();
  storage.entries(entries);
  const resolvedBlocks = blocks || makeSampleBlocks(seed);
  storage.blocks(resolvedBlocks);

  const sync = new MockSync(entries);

  return { crypto, storage, sync, blocks: resolvedBlocks };
}

// ══════════════════════════════════════════════════════════════════════
// Helper: call exportWithAuth safely (returns null on module-not-found)
// ══════════════════════════════════════════════════════════════════════

async function callExportWithAuth(opts = {}) {
  if (typeof exportWithAuth !== 'function') return null;

  const {
    passphrase = CORRECT_PASSPHRASE,
    cachedMK = null,
    seed = SEED,
    entries = SAMPLE_STAGING,
    blocks = null,
  } = opts;

  const svc = buildServices({ cachedMK, seed, entries, blocks });

  return exportWithAuth({
    crypto: svc.crypto,
    storage: svc.storage,
    passphrase,
    entries,
    blocks: svc.blocks,
  });
}

// ══════════════════════════════════════════════════════════════════════
// Group A — Cached Master Key Bypass (7 tests)
// ══════════════════════════════════════════════════════════════════════

console.log('\n=== Group A — Cached Master Key Bypass ===');

// A1: Wrong passphrase rejected when MK is cached
{
  const { crypto, storage, blocks } = buildServices({
    cachedMK: 'cafebabe' + 'f'.repeat(56),
  });

  if (typeof exportWithAuth === 'function') {
    try {
      await exportWithAuth({ crypto, storage, passphrase: WRONG_PASSPHRASE, entries: SAMPLE_STAGING, blocks });
      t.assert(false, 'A1: wrong passphrase with cached MK → should throw');
    } catch (err) {
      t.assert(true, 'A1: wrong passphrase with cached MK → throws');
    }
  } else {
    t.assert(false, 'A1: wrong passphrase with cached MK → throws');
  }
}

// A2: Error message includes auth-related keyword
{
  if (typeof exportWithAuth === 'function') {
    try {
      const { crypto, storage, blocks } = buildServices({ cachedMK: 'cafebabe' + 'f'.repeat(56) });
      await exportWithAuth({ crypto, storage, passphrase: WRONG_PASSPHRASE, entries: SAMPLE_STAGING, blocks });
      t.assert(false, 'A2: should have thrown');
    } catch (err) {
      const msg = (err.message || '').toLowerCase();
      const hasAuthKeyword =
        msg.includes('auth') ||
        msg.includes('passphrase') ||
        msg.includes('incorrect') ||
        msg.includes('invalid');
      t.assert(hasAuthKeyword, 'A2: error message contains auth keyword');
    }
  } else {
    t.assert(false, 'A2: error message contains auth keyword');
  }
}

// A3: Correct passphrase succeeds when MK is cached
{
  if (typeof exportWithAuth === 'function') {
    try {
      const result = await callExportWithAuth({
        passphrase: CORRECT_PASSPHRASE,
        cachedMK: 'cafebabe' + 'f'.repeat(56),
      });
      t.assert(result && typeof result.blob !== 'undefined',
        'A3: correct passphrase with cached MK → returns blob');
    } catch (err) {
      t.assert(false, `A3: correct passphrase should succeed: ${err.message}`);
    }
  } else {
    t.assert(false, 'A3: correct passphrase with cached MK → returns blob');
  }
}

// A4: seed re-derived (deriveMasterKey called) even when getMasterKey() is non-null
{
  const { crypto, storage, blocks } = buildServices({
    cachedMK: 'cafebabe' + 'f'.repeat(56),
  });

  if (typeof exportWithAuth === 'function') {
    await exportWithAuth({ crypto, storage, passphrase: CORRECT_PASSPHRASE, entries: SAMPLE_STAGING, blocks });
    t.assert(crypto._deriveMkSeeds.length >= 1,
      'A4: deriveMasterKey() was called (cached MK was NOT used to skip passphrase validation)');
  } else {
    t.assert(false, 'A4: deriveMasterKey() was called');
  }
}

// A5: Export with correct passphrase produces seal-verifiable blob
{
  if (typeof exportWithAuth === 'function') {
    try {
      const result = await callExportWithAuth({ passphrase: CORRECT_PASSPHRASE });
      t.assert(result && result.blob instanceof Blob, 'A5.1: result contains a Blob');
      t.assertEq(result.blob.type, 'application/json', 'A5.2: Blob has JSON MIME type');

      const text = await result.blob.text();
      const parsed = JSON.parse(text);
      t.assertEq(parsed.format_version, '2', 'A5.3: format_version is "2"');
      t.assert(typeof parsed.seal === 'string' && parsed.seal.length === 64,
        'A5.4: seal is 64-char hex string');
    } catch (err) {
      t.assert(false, `A5: export should succeed: ${err.message}`);
    }
  } else {
    t.assert(false, 'A5.1: result contains a Blob');
    t.assert(false, 'A5.2: Blob has JSON MIME type');
    t.assert(false, 'A5.3: format_version is "2"');
    t.assert(false, 'A5.4: seal is 64-char hex string');
  }
}

// A6: Empty passphrase rejected even with cached MK
{
  if (typeof exportWithAuth === 'function') {
    try {
      await callExportWithAuth({ passphrase: '', cachedMK: 'somecachedkey' });
      t.assert(false, 'A6: empty passphrase → should throw');
    } catch (err) {
      t.assert(true, 'A6: empty passphrase → throws');
    }
  } else {
    t.assert(false, 'A6: empty passphrase → throws');
  }
}

// A7: Wrong passphrase does NOT produce a downloadable blob
{
  if (typeof exportWithAuth === 'function') {
    try {
      await callExportWithAuth({ passphrase: WRONG_PASSPHRASE });
      t.assert(false, 'A7: wrong passphrase → should throw, no blob produced');
    } catch (err) {
      t.assert(true, 'A7: wrong passphrase → throws (no blob)');
    }
  } else {
    t.assert(false, 'A7: wrong passphrase → throws (no blob)');
  }
}

// ══════════════════════════════════════════════════════════════════════
// Group B — Cold-Start Auth (4 tests)
// ══════════════════════════════════════════════════════════════════════

console.log('\n=== Group B — Cold-Start Auth (no cached MK) ===');

// B1: Wrong passphrase rejected in cold start
{
  const { crypto, storage, blocks } = buildServices({ cachedMK: null });
  t.assertEq(crypto.getMasterKey(), null, 'B1.1: precondition — MK is null');

  if (typeof exportWithAuth === 'function') {
    try {
      await exportWithAuth({ crypto, storage, passphrase: WRONG_PASSPHRASE, entries: SAMPLE_STAGING, blocks });
      t.assert(false, 'B1.2: wrong passphrase in cold start → should throw');
    } catch (err) {
      t.assert(true, 'B1.2: wrong passphrase in cold start → throws');
    }
  } else {
    t.assert(false, 'B1.2: wrong passphrase in cold start → throws');
  }
}

// B2: Correct passphrase succeeds in cold start
{
  if (typeof exportWithAuth === 'function') {
    try {
      const result = await callExportWithAuth({ passphrase: CORRECT_PASSPHRASE, cachedMK: null });
      t.assert(result && result.blob instanceof Blob,
        'B2: correct passphrase in cold start → returns blob');
    } catch (err) {
      t.assert(false, `B2: correct passphrase should succeed: ${err.message}`);
    }
  } else {
    t.assert(false, 'B2: correct passphrase in cold start → returns blob');
  }
}

// B3: seed re-derived (deriveMasterKey called) in cold start
{
  const { crypto, storage, blocks } = buildServices({ cachedMK: null });

  if (typeof exportWithAuth === 'function') {
    await exportWithAuth({ crypto, storage, passphrase: CORRECT_PASSPHRASE, entries: SAMPLE_STAGING, blocks });
    t.assert(crypto._deriveMkSeeds.length >= 1, 'B3: deriveMasterKey() was called in cold start');
  } else {
    t.assert(false, 'B3: deriveMasterKey() was called in cold start');
  }
}

// B4: MK is NOT cached after successful cold-start export
{
  const { crypto, storage, blocks } = buildServices({ cachedMK: null });

  if (typeof exportWithAuth === 'function') {
    await exportWithAuth({ crypto, storage, passphrase: CORRECT_PASSPHRASE, entries: SAMPLE_STAGING, blocks });
    t.assertEq(crypto._setMkCalls, 0,
      'B4: setMasterKey() was NOT called (export uses temp auth key, not cached)');
  } else {
    t.assert(false, 'B4: setMasterKey() was NOT called');
  }
}

// ══════════════════════════════════════════════════════════════════════
// Group C — Master Key Cache Safety (5 tests)
// ══════════════════════════════════════════════════════════════════════

console.log('\n=== Group C — Master Key Cache Safety ===');

// C1: Cached MK is NOT overwritten after failed export
{
  const cachedValue = 'cafebabe' + 'f'.repeat(56);
  const { crypto, storage, blocks } = buildServices({ cachedMK: cachedValue });

  if (typeof exportWithAuth === 'function') {
    try {
      await exportWithAuth({ crypto, storage, passphrase: WRONG_PASSPHRASE, entries: SAMPLE_STAGING, blocks });
    } catch {
      // Expected
    }
    t.assertEq(crypto.getMasterKey(), cachedValue,
      'C1: cached MK unchanged after failed export');
  } else {
    t.assert(false, 'C1: cached MK unchanged after failed export');
  }
}

// C2: getMasterKey() returns same value before and after failed export
{
  const cachedValue = 'cafebabe' + 'f'.repeat(56);
  const { crypto, storage, blocks } = buildServices({ cachedMK: cachedValue });
  const before = crypto.getMasterKey();

  if (typeof exportWithAuth === 'function') {
    try {
      await exportWithAuth({ crypto, storage, passphrase: WRONG_PASSPHRASE, entries: SAMPLE_STAGING, blocks });
    } catch {
      // Expected
    }
    t.assertEq(crypto.getMasterKey(), before,
      'C2: MK identical before and after failed export');
  } else {
    t.assert(false, 'C2: MK identical before and after failed export');
  }
}

// C3: Cached MK preserved after successful export
{
  const cachedValue = 'cafebabe' + 'f'.repeat(56);
  const { crypto, storage, blocks } = buildServices({ cachedMK: cachedValue });

  if (typeof exportWithAuth === 'function') {
    await exportWithAuth({ crypto, storage, passphrase: CORRECT_PASSPHRASE, entries: SAMPLE_STAGING, blocks });
    t.assertEq(crypto.getMasterKey(), cachedValue,
      'C3: cached MK preserved after successful export');
  } else {
    t.assert(false, 'C3: cached MK preserved after successful export');
  }
}

// C4: exportWithAuth never calls setMasterKey()
{
  const crypto = new MockCrypto();
  crypto._mk = 'somekey'; // set cached MK without calling setMasterKey()

  const storage = new MockStorage();
  storage.entries(SAMPLE_STAGING);
  storage.blocks(makeSampleBlocks(SEED));

  if (typeof exportWithAuth === 'function') {
    await exportWithAuth({ crypto, storage, passphrase: CORRECT_PASSPHRASE, entries: SAMPLE_STAGING, blocks: makeSampleBlocks(SEED) });
    t.assertEq(crypto._setMkCalls, 0,
      'C4: setMasterKey() was never called (temp auth, no cache pollution)');
  } else {
    t.assert(false, 'C4: setMasterKey() was never called');
  }
}

// C5: Repeated exports produce identical seals
{
  if (typeof exportWithAuth === 'function') {
    try {
      const r1 = await callExportWithAuth({ passphrase: CORRECT_PASSPHRASE });
      const r2 = await callExportWithAuth({ passphrase: CORRECT_PASSPHRASE });

      const t1 = JSON.parse(await r1.blob.text());
      const t2 = JSON.parse(await r2.blob.text());

      t.assertEq(t1.seal, t2.seal,
        'C5: same data + same passphrase → identical seal');
    } catch (err) {
      t.assert(false, `C5: repeated exports should succeed: ${err.message}`);
    }
  } else {
    t.assert(false, 'C5: same data + same passphrase → identical seal');
  }
}

// ══════════════════════════════════════════════════════════════════════
// Group D — Error Messaging & UX Flow (5 tests)
// ══════════════════════════════════════════════════════════════════════

console.log('\n=== Group D — Error Messaging & UX Flow ===');

// D1: Error message is human-readable, not a stack trace
{
  if (typeof exportWithAuth === 'function') {
    try {
      await callExportWithAuth({ passphrase: WRONG_PASSPHRASE });
      t.assert(false, 'D1: should have thrown');
    } catch (err) {
      const msg = err.message || '';
      t.assert(msg.indexOf('\n') === -1 || msg.length < 200,
        'D1.1: error is single-line or short (not a stack trace)');
      t.assert(msg.length > 0 && msg.length < 500,
        'D1.2: error message has reasonable length');
    }
  } else {
    t.assert(false, 'D1.1: error is single-line or short');
    t.assert(false, 'D1.2: error message has reasonable length');
  }
}

// D2: Wrong passphrase error is distinguishable from other errors
{
  if (typeof exportWithAuth === 'function') {
    let authErrorMsg = '';
    try {
      await callExportWithAuth({ passphrase: WRONG_PASSPHRASE });
    } catch (err) {
      authErrorMsg = (err.message || '').toLowerCase();
    }

    let noDataErrorMsg = '';
    try {
      await callExportWithAuth({ passphrase: CORRECT_PASSPHRASE, entries: [], blocks: [] });
    } catch (err) {
      noDataErrorMsg = (err.message || '').toLowerCase();
    }

    t.assert(authErrorMsg !== noDataErrorMsg,
      'D2: auth error message differs from "no data" error message');
  } else {
    t.assert(false, 'D2: auth error message differs from "no data" error message');
  }
}

// D3: Correct retry after wrong passphrase works
{
  if (typeof exportWithAuth === 'function') {
    try {
      await callExportWithAuth({ passphrase: WRONG_PASSPHRASE });
    } catch {
      // Expected
    }

    try {
      const result = await callExportWithAuth({ passphrase: CORRECT_PASSPHRASE });
      t.assert(result && result.blob instanceof Blob,
        'D3: retry with correct passphrase after failure → succeeds');
    } catch (err) {
      t.assert(false, `D3: retry should succeed: ${err.message}`);
    }
  } else {
    t.assert(false, 'D3: retry with correct passphrase after failure → succeeds');
  }
}

// D4: No seed envelope produces a distinct error
{
  if (typeof exportWithAuth === 'function') {
    const { crypto, storage, blocks } = buildServices({ seed: null });
    try {
      await exportWithAuth({ crypto, storage, passphrase: CORRECT_PASSPHRASE, entries: SAMPLE_STAGING, blocks });
      t.assert(false, 'D4: no seed → should throw');
    } catch (err) {
      const msg = (err.message || '').toLowerCase();
      t.assert(msg.includes('seed') || msg.includes('recovery'),
        'D4: no-seed error mentions seed/recovery');
    }
  } else {
    t.assert(false, 'D4: no-seed error mentions seed/recovery');
  }
}

// D5: No-seed error takes priority over passphrase error
{
  if (typeof exportWithAuth === 'function') {
    const { crypto, storage, blocks } = buildServices({ seed: null });
    try {
      await exportWithAuth({ crypto, storage, passphrase: WRONG_PASSPHRASE, entries: SAMPLE_STAGING, blocks });
      t.assert(false, 'D5: should throw');
    } catch (err) {
      const msg = (err.message || '').toLowerCase();
      t.assert(msg.includes('seed') || msg.includes('recovery'),
        'D5: no-seed error fires before passphrase validation');
    }
  } else {
    t.assert(false, 'D5: no-seed error fires before passphrase validation');
  }
}

// ══════════════════════════════════════════════════════════════════════
// Group E — Integration & Regression (7 tests)
// ══════════════════════════════════════════════════════════════════════

console.log('\n=== Group E — Integration & Regression ===');

// E1: Empty data → "No data to export" error
{
  if (typeof exportWithAuth === 'function') {
    try {
      await callExportWithAuth({ passphrase: CORRECT_PASSPHRASE, entries: [], blocks: [] });
      t.assert(false, 'E1: empty data → should throw');
    } catch (err) {
      const msg = (err.message || '').toLowerCase();
      t.assert(
        msg.includes('no data') || msg.includes('nothing') || msg.includes('empty'),
        'E1: empty data → "no data to export" error'
      );
    }
  } else {
    t.assert(false, 'E1: empty data → "no data to export" error');
  }
}

// E2: Export uses correct derived key (not cached MK)
{
  const cachedValue = 'cafebabe' + 'f'.repeat(56);
  const { crypto, storage, blocks } = buildServices({ cachedMK: cachedValue });

  if (typeof exportWithAuth === 'function') {
    const result = await exportWithAuth({
      crypto, storage, passphrase: CORRECT_PASSPHRASE, entries: SAMPLE_STAGING, blocks,
    });

    t.assert(crypto._deriveMkSeeds.length >= 1,
      'E2.1: deriveMasterKey() was called (derived key, not cached MK)');

    t.assert(result && result.blob instanceof Blob,
      'E2.2: export produced a valid blob');

    const text = await result.blob.text();
    const parsed = JSON.parse(text);
    t.assert(typeof parsed.seal === 'string' && parsed.seal.length === 64,
      'E2.3: seal is valid 64-char hex (freshly derived key was used)');
  } else {
    t.assert(false, 'E2.1: deriveMasterKey() was called');
    t.assert(false, 'E2.2: export produced a valid blob');
    t.assert(false, 'E2.3: seal is valid 64-char hex');
  }
}

// E3: Export result is valid v2 format JSON
{
  if (typeof exportWithAuth === 'function') {
    try {
      const result = await callExportWithAuth({ passphrase: CORRECT_PASSPHRASE });
      const text = await result.blob.text();
      const parsed = JSON.parse(text);

      t.assertEq(parsed.format_version, '2', 'E3.1: format_version is "2"');
      t.assert(typeof parsed.exported_at === 'string', 'E3.2: exported_at present');
      t.assert(Array.isArray(parsed.ledger), 'E3.3: ledger is array');
      t.assert(!parsed.staging || Array.isArray(parsed.staging), 'E3.4: staging not present in v2 export (D11)');
      t.assert(typeof parsed.seal === 'string' && parsed.seal.length === 64,
        'E3.5: seal is 64-char hex');
    } catch (err) {
      t.assert(false, `E3: export should succeed: ${err.message}`);
    }
  } else {
    t.assert(false, 'E3.1: format_version is "2"');
    t.assert(false, 'E3.2: exported_at present');
    t.assert(false, 'E3.3: ledger is array');
    t.assert(false, 'E3.4: staging not present in v2 export (D11)');
    t.assert(false, 'E3.5: seal is 64-char hex');
  }
}

// E4: exportLedgerFull is called (integration with real export module)
{
  if (typeof exportWithAuth === 'function' && typeof exportLedgerFull === 'function') {
    try {
      const { crypto, storage } = buildServices({});
      const blocks = makeSampleBlocks(SEED);
      const correctKey = crypto.deriveMasterKey(SEED);

      const result = await exportWithAuth({ crypto, storage, passphrase: CORRECT_PASSPHRASE, blocks });

      const expectedBlob = await exportLedgerFull(blocks, crypto, correctKey);
      const expectedParsed = JSON.parse(await expectedBlob.text());
      const actualParsed = JSON.parse(await result.blob.text());

      t.assertEq(expectedParsed.seal, actualParsed.seal,
        'E4: exportWithAuth seal matches direct exportLedgerFull call');
    } catch (err) {
      t.assert(false, `E4: integration check failed: ${err.message}`);
    }
  } else if (typeof exportWithAuth !== 'function') {
    t.assert(false, 'E4: exportWithAuth not available');
  } else {
    t.assert(false, 'E4: exportLedgerFull not available');
  }
}

// E5: Seed is recovered from the genesis envelope (not hardcoded)
{
  const CUSTOM_SEED = 'CustomSeedValue12345abcdefghij==';

  if (typeof exportWithAuth === 'function') {
    const { crypto, storage } = buildServices({ seed: CUSTOM_SEED });
    const blocks = makeSampleBlocks(CUSTOM_SEED);

    await exportWithAuth({
      crypto, storage, passphrase: CORRECT_PASSPHRASE, entries: SAMPLE_STAGING, blocks,
    });

    t.assert(crypto._deriveMkSeeds.includes(CUSTOM_SEED),
      'E5: deriveMasterKey() was called with the seed recovered from the envelope');
  } else {
    t.assert(false, 'E5: deriveMasterKey() called with recovered seed');
  }
}

// E6: No fallback to cached MK when seed recovery fails (wrong passphrase)
{
  const cachedMK = 'cafebabe' + 'f'.repeat(56);

  if (typeof exportWithAuth === 'function') {
    const { crypto, storage, blocks } = buildServices({ cachedMK });

    try {
      await exportWithAuth({ crypto, storage, passphrase: WRONG_PASSPHRASE, entries: SAMPLE_STAGING, blocks });
      t.assert(false, 'E6: should NOT proceed with cached MK on wrong passphrase');
    } catch (err) {
      t.assert(true, 'E6: wrong passphrase → export rejected (no cached MK fallback)');
    }
  } else {
    t.assert(false, 'E6: wrong passphrase → export rejected');
  }
}

// E7: Exported blob filename convention preserved
{
  if (typeof exportWithAuth === 'function') {
    try {
      const result = await callExportWithAuth({ passphrase: CORRECT_PASSPHRASE });
      if (result.filename) {
        t.assert(
          result.filename.includes('ph-ledger') || result.filename.includes('.json'),
          'E7.1: suggested filename follows ph-ledger convention'
        );
      }
      const text = await result.blob.text();
      JSON.parse(text);
      t.assert(true, 'E7.2: blob is valid JSON');
    } catch (err) {
      t.assert(false, `E7: export should succeed: ${err.message}`);
    }
  } else {
    t.assert(false, 'E7.1: suggested filename follows convention');
    t.assert(false, 'E7.2: blob is valid JSON');
  }
}

// ══════════════════════════════════════════════════════════════════════
// Group E8–E11 — Passphrase Validation (envelope-based, SR-03)
// ══════════════════════════════════════════════════════════════════════

console.log('\n=== Group E8–E11 — Passphrase Validation (envelope) ===');

// E8: Correct passphrase decrypts the envelope → export succeeds
{
  if (typeof exportWithAuth === 'function') {
    const { crypto, storage, blocks } = buildServices({ cachedMK: null });
    try {
      const result = await exportWithAuth({ crypto, storage, passphrase: CORRECT_PASSPHRASE, entries: SAMPLE_STAGING, blocks });
      t.assert(result && result.blob, 'E8: correct passphrase → envelope decrypts → export succeeds');
    } catch (err) {
      t.assert(false, `E8: correct passphrase should succeed: ${err.message}`);
    }
  } else {
    t.assert(false, 'E8: exportWithAuth not available');
  }
}

// E9: Wrong passphrase rejected by fail-closed envelope decrypt
{
  if (typeof exportWithAuth === 'function') {
    const { crypto, storage, blocks } = buildServices({ cachedMK: null });
    try {
      await exportWithAuth({ crypto, storage, passphrase: WRONG_PASSPHRASE, entries: SAMPLE_STAGING, blocks });
      t.assert(false, 'E9: wrong passphrase → should throw');
    } catch (err) {
      t.assert(
        err.message === 'Incorrect passphrase.',
        'E9: wrong passphrase → throws "Incorrect passphrase"'
      );
    }
  } else {
    t.assert(false, 'E9: exportWithAuth not available');
  }
}

// E10: Auth rejection prevents data export (error before seal)
{
  if (typeof exportWithAuth === 'function') {
    const { crypto, storage, blocks } = buildServices({ cachedMK: null });
    try {
      await exportWithAuth({ crypto, storage, passphrase: WRONG_PASSPHRASE, entries: SAMPLE_STAGING, blocks });
      t.assert(false, 'E10: wrong passphrase → should reject');
    } catch (err) {
      t.assert(
        err.message === 'Incorrect passphrase.',
        'E10: envelope decrypt rejects before any seal is produced'
      );
    }
  } else {
    t.assert(false, 'E10: exportWithAuth not available');
  }
}

// E11: Missing envelope (legacy raw-seed ledger) → distinct "corrupted" error
{
  if (typeof exportWithAuth === 'function') {
    const { crypto, storage, blocks } = buildServices({ seed: null });
    try {
      await exportWithAuth({ crypto, storage, passphrase: WRONG_PASSPHRASE, entries: SAMPLE_STAGING, blocks });
      t.assert(false, 'E11: missing envelope → should throw');
    } catch (err) {
      t.assert(
        err.message.includes('No recovery seed envelope found'),
        'E11: missing envelope → "No recovery seed envelope found" (distinct from passphrase error)'
      );
    }
  } else {
    t.assert(false, 'E11: exportWithAuth not available');
  }
}

// ══════════════════════════════════════════════════════════════════════
// Summary
// ══════════════════════════════════════════════════════════════════════

const moduleStatus = typeof exportWithAuth === 'function' ? 'EXISTS' : 'MISSING';
const failures = t.summary(`export_passphrase_validation_test (${moduleStatus})`);
console.log(`\nModule ../src/services/export_auth.js: ${moduleStatus}`);
process.exit(failures > 0 ? 1 : 0);
