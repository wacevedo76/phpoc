/**
 * staging_hash_unification.mjs — ADR-034 P4 Group I (Web) — Phase 2 (RED).
 *
 * Blueprint: docs/planning/STAGING_POLLING_REMOVAL_HASH_UNIFICATION_PHASE1.md
 *
 * Group I (Web, 2 assertions): retire the Web Tier-1 encrypted-index SHA.
 * P4 stops pushing REMOTE_STAGING_HASH_INDEX_SHA256 (the encrypted-index SHA)
 * from pushBlobOnly and deletes the computeHashForIndex helper. The O(1)
 * index itself (buildStagingHashIndex / compareStagingHashIndexes +
 * REMOTE_STAGING_HASH_INDEX) survives.
 *
 *   I5  pushBlobOnly(mk) no longer pushes REMOTE_STAGING_HASH_INDEX_SHA256
 *       (only the index).
 *   I6  computeHashForIndex is no longer exported from staging_hash_index.js.
 *
 * Both assertions must FAIL until Phase 3 lands.
 *
 * Usage:
 *   node test/staging_hash_unification.mjs
 */

import { createHash } from 'crypto';

import { SyncService } from '../src/sync/sync.js';
import { MemoryBackend } from '../src/sync/storage.js';
import * as stagingHashIndex from '../src/sync/staging_hash_index.js';
import { REMOTE_STAGING_HASH_INDEX, REMOTE_STAGING_HASH_INDEX_SHA256 } from '../src/sync/keys.js';
import { TestHelpers } from './test_helpers.mjs';

const t = new TestHelpers();

// ══════════════════════════════════════════════════════════════════════
// Mock transport (in-memory R2 simulation, mirrors sync_service_test.mjs)
// ══════════════════════════════════════════════════════════════════════

class MockTransport {
  constructor() {
    this._store = new Map();
    this._pushCalls = [];
    this._pullCalls = [];
  }

  async pull(path) {
    this._pullCalls.push(path);
    const val = this._store.get(path);
    return val !== undefined ? val : null;
  }

  async push(path, data) {
    this._pushCalls.push({ path, size: data?.length || 0 });
    this._store.set(path, data);
  }

  async delete(path) {
    this._store.delete(path);
  }

  async listFiles(prefix) {
    const results = [];
    for (const [path] of this._store) {
      if (path.startsWith(prefix)) results.push(path.slice(prefix.length));
    }
    return results;
  }
}

// ══════════════════════════════════════════════════════════════════════
// Mock crypto (mirrors sync_service_test.mjs — proven against capture/push)
// ══════════════════════════════════════════════════════════════════════

class MockCrypto {
  constructor() {
    this._uuidCounter = 0;
    this._specCounter = 0;
    this._mk = null;
  }

  sha256(data) {
    return createHash('sha256').update(data, 'utf-8').digest('hex');
  }

  generateUuid() {
    this._uuidCounter++;
    return `00000000-0000-0000-0000-${String(this._uuidCounter).padStart(12, '0')}`;
  }

  generateDeviceSpecifier() {
    this._specCounter++;
    return `spec${String(this._specCounter).padStart(31, '0')}`;
  }

  getMasterKey() { return this._mk; }
  setMasterKey(k) { this._mk = k; }
  hasMasterKey() { return !!this._mk; }

  getDeviceId(mk) {
    return `dev-${(mk || '').slice(0, 8)}`;
  }

  seal(jsonStr, masterKey) {
    if (!masterKey) masterKey = this._mk || 'deadbeef';
    return createHash('sha256').update(masterKey + ':' + jsonStr).digest('hex');
  }

  obfuscateBlob(plaintext, mk) {
    const plainBytes = Buffer.from(plaintext, 'utf-8');
    const keyFingerprint = mk
      ? createHash('sha256').update(mk).digest().slice(0, 4)
      : Buffer.alloc(4);
    return Buffer.concat([keyFingerprint, plainBytes]).toString('base64');
  }

  deobfuscateBlob(b64, mk) {
    try {
      const obfuscated = Buffer.from(b64, 'base64');
      const storedFingerprint = obfuscated.slice(0, 4);
      if (mk) {
        const expectedFingerprint = createHash('sha256').update(mk).digest().slice(0, 4);
        if (!storedFingerprint.equals(expectedFingerprint)) {
          throw new Error('key mismatch');
        }
      }
      return obfuscated.slice(4).toString('utf-8');
    } catch {
      throw new Error('deobfuscation failed');
    }
  }

  encrypt(plaintext) {
    return `enc:${plaintext}`;
  }

  encryptWithCachedKey(plaintext) {
    return `enc:${plaintext}`;
  }

  decrypt(ciphertextHex) {
    if (ciphertextHex && typeof ciphertextHex === 'string' && ciphertextHex.startsWith('enc:')) {
      return ciphertextHex.slice(4);
    }
    return ciphertextHex;
  }

  decryptWithCachedKey(ciphertextHex) {
    if (ciphertextHex && typeof ciphertextHex === 'string' && ciphertextHex.startsWith('enc:')) {
      return ciphertextHex.slice(4);
    }
    if (ciphertextHex && typeof ciphertextHex === 'string' && ciphertextHex.startsWith('plain:')) {
      return ciphertextHex.slice(6);
    }
    return ciphertextHex;
  }
}

async function runTests() {
  const mk = 'i5-p4----i5-p4----i5-p4----i5-p4----i5-p4';

  console.log('\n── Group I (Web): staging hash unification ──');

  // ── I5: pushBlobOnly no longer pushes the encrypted-index SHA ──
  {
    const storage = new MemoryBackend();
    const crypto = new MockCrypto();
    crypto.setMasterKey(mk);
    const transport = new MockTransport();
    const sync = new SyncService(storage, crypto, transport, { cookieTtlMinutes: 30 });

    await sync.capture({ title: 'I5 Entry', startEpoch: 1000 });
    await sync.pushBlobOnly(mk, 'device-i5');

    t.assert(transport._store.has(REMOTE_STAGING_HASH_INDEX),
      'I5a: the O(1) hash index is still pushed after blob push');
    t.assert(!transport._store.has(REMOTE_STAGING_HASH_INDEX_SHA256),
      'I5b: the encrypted-index SHA must no longer be pushed (superseded by cookie staging_hash)');
  }

  // ── I6: computeHashForIndex is no longer exported ──
  {
    t.assert('computeHashForIndex' in stagingHashIndex === false,
      'I6: computeHashForIndex must be removed from staging_hash_index.js');
    t.assert(typeof stagingHashIndex.buildStagingHashIndex === 'function',
      'I6: buildStagingHashIndex must remain (O(1) index)');
    t.assert(typeof stagingHashIndex.compareStagingHashIndexes === 'function',
      'I6: compareStagingHashIndexes must remain (O(1) diff)');
  }

  const failed = t.summary('Staging Hash Unification (Web Group I)');
  if (failed > 0) process.exitCode = 1;
}

runTests().catch(err => {
  console.error('FATAL:', err.message);
  process.exit(1);
});
