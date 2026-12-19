/**
 * staging_read_flow_hash_gate.mjs — ADR-034 P3 read-flow hash gate (Phase 2 RED).
 *
 * Read-flow hash gate (group G): when the fast-path phase finds a matching
 * device specifier, it compares the remote cookie's `staging_hash` against the
 * local cookie's `last_seen_hash` and short-circuits the blob pull+push when
 * they are equal.
 *
 * Groups:
 *   G-Web (G7–G12):
 *     G7 equal hashes → READY with NO blob push/pull (skip blob I/O).
 *     G8 differing hashes → blob is pulled (reconcile).
 *     G9 remote lacks staging_hash (legacy) → blob pulled (treat as changed).
 *     G10 local lacks last_seen_hash (first run) → blob pulled (treat as changed).
 *     G11 specifier mismatch → REAUTH_NEEDED even when hashes match.
 *     G12 after a differing-hash reconcile, last_seen_hash is refreshed.
 *
 * RED expectations:
 *   G7 fails (current _fastPathPhase always pushBlobOnly on a specifier match;
 *   no hash gate exists yet). G8/G9/G10 fail (current fast path pushes the blob
 *   rather than pulling it). G12 fails (pushBlobOnly never refreshes the local
 *   baseline). G11 is a guard (specifier mismatch already → REAUTH_NEEDED).
 *
 * Blueprint: docs/planning/STAGING_READ_FLOW_HASH_GATE_PHASE1.md
 *
 * Run:
 *   node --test test/staging_read_flow_hash_gate.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'crypto';

import { SyncService, SyncResult } from '../src/sync/sync.js';
import { MemoryBackend } from '../src/sync/storage.js';
import {
  computeStagingHash,
  dtoToCanonicalRow,
} from '../src/sync/remote_sync.js';
import {
  REMOTE_STAGING_BLOB,
  REMOTE_DEVICE_COOKIE,
  LOCAL_COOKIE,
} from '../src/sync/keys.js';

// ── Mocks (mirror staging_mutation_wiring.mjs) ───────────────────────────

class MockTransport {
  constructor() {
    this._store = new Map();
    this.pushOrder = []; // only blob/cookie pushes, in order
    this.pullLog = [];   // every path pulled, in order
  }
  async pull(path) {
    this.pullLog.push(path);
    return this._store.get(path) ?? null;
  }
  async push(path, data) {
    this._store.set(path, data);
    if (path === REMOTE_STAGING_BLOB) this.pushOrder.push('blob');
    else if (path === REMOTE_DEVICE_COOKIE) this.pushOrder.push('cookie');
  }
  async delete(path) { this._store.delete(path); }
  async listFiles(prefix) {
    return [...this._store.keys()].filter((p) => p.startsWith(prefix)).map((p) => p.slice(prefix.length));
  }
  resetCache() {}
}

class MockCrypto {
  constructor() {
    this._uuidCounter = 0;
    this._specCounter = 0;
    this._mk = null;
  }
  sha256(data) { return createHash('sha256').update(data, 'utf-8').digest('hex'); }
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
  clearMasterKey() { this._mk = null; }
  seal(jsonStr, masterKey) {
    const mk = masterKey || this._mk || 'deadbeef';
    return createHash('sha256').update(mk + ':' + jsonStr).digest('hex');
  }
  obfuscateBlob(plaintext, mk) {
    const plainBytes = Buffer.from(plaintext, 'utf-8');
    const keyFingerprint = mk
      ? createHash('sha256').update(mk).digest().slice(0, 4)
      : Buffer.alloc(4);
    return Buffer.concat([keyFingerprint, plainBytes]).toString('base64');
  }
  deobfuscateBlob(b64, mk) {
    const obfuscated = Buffer.from(b64, 'base64');
    const storedFingerprint = obfuscated.slice(0, 4);
    if (mk) {
      const expectedFingerprint = createHash('sha256').update(mk).digest().slice(0, 4);
      if (!storedFingerprint.equals(expectedFingerprint)) throw new Error('key mismatch');
    }
    return obfuscated.slice(4).toString('utf-8');
  }
  decryptWithCachedKey(ciphertextHex) {
    if (ciphertextHex && typeof ciphertextHex === 'string' && ciphertextHex.startsWith('plain:')) return ciphertextHex.slice(6);
    if (ciphertextHex && typeof ciphertextHex === 'string' && ciphertextHex.startsWith('enc:')) return ciphertextHex.slice(4);
    return ciphertextHex;
  }
  decrypt(ciphertextHex, _mk) {
    if (ciphertextHex && typeof ciphertextHex === 'string' && ciphertextHex.startsWith('enc:')) return ciphertextHex.slice(4);
    return ciphertextHex;
  }
  encrypt(plaintext, _mk) { return `enc:${plaintext}`; }
  encryptWithCachedKey(plaintext) { return `enc:${plaintext}`; }
  authenticate(passphrase, seed) {
    const hash = createHash('sha256').update(passphrase + ':' + seed).digest('hex');
    this._mk = hash;
    return hash;
  }
}

const MK = 'ab'.repeat(32); // 64-hex master key (deterministic HMAC device id)
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

// ── Helpers ──────────────────────────────────────────────────────────────

function makeSync() {
  const storage = new MemoryBackend();
  const crypto = new MockCrypto();
  const transport = new MockTransport();
  crypto.setMasterKey(MK);
  const sync = new SyncService(storage, crypto, transport, { cookieTtlMinutes: 30 });
  return { storage, crypto, transport, sync };
}

/** Seed a local cookie with a fixed specifier + optional extra fields. */
async function seedLocalCookie(storage, specifier, extra = {}) {
  await storage.set(LOCAL_COOKIE, {
    device_specifier: specifier,
    creation_time: Date.now(),
    ...extra,
  });
}

/** Pre-populate the remote device cookie (verbatim). */
async function seedRemoteCookie(transport, specifier, stagingHash = undefined) {
  const cookie = {
    device_uuid: '00000000-0000-0000-0000-000000000001',
    device_specifier: specifier,
    seq: 1,
  };
  if (stagingHash !== undefined) cookie.staging_hash = stagingHash;
  transport._store.set(REMOTE_DEVICE_COOKIE, new TextEncoder().encode(JSON.stringify(cookie)));
}

// ──────────────────────────────────────────────────────────────────────────
// Group G-Web — read-flow hash gate
// ──────────────────────────────────────────────────────────────────────────

test('G7: equal hashes → READY with no blob push/pull', async () => {
  const { storage, transport, sync } = makeSync();
  await seedLocalCookie(storage, 's1', { last_seen_hash: HASH_A });
  await seedRemoteCookie(transport, 's1', HASH_A);

  const result = await sync.checkAndSync();

  assert.equal(result, SyncResult.READY);
  assert.ok(!transport.pushOrder.includes('blob'), `G7 pushed the blob: ${transport.pushOrder}`);
  assert.ok(!transport.pullLog.includes(REMOTE_STAGING_BLOB), `G7 pulled the blob: ${transport.pullLog}`);
});

test('G8: differing hashes → blob is pulled (reconcile)', async () => {
  const { storage, transport, sync } = makeSync();
  await seedLocalCookie(storage, 's1', { last_seen_hash: HASH_A });
  await seedRemoteCookie(transport, 's1', HASH_B);

  const result = await sync.checkAndSync();

  assert.equal(result, SyncResult.READY);
  assert.ok(transport.pullLog.includes(REMOTE_STAGING_BLOB), `G8 did not pull the blob: ${transport.pullLog}`);
});

test('G9: missing remote staging_hash → blob pulled (treat as changed)', async () => {
  const { storage, transport, sync } = makeSync();
  await seedLocalCookie(storage, 's1', { last_seen_hash: HASH_A });
  await seedRemoteCookie(transport, 's1', undefined);

  const result = await sync.checkAndSync();

  assert.equal(result, SyncResult.READY);
  assert.ok(transport.pullLog.includes(REMOTE_STAGING_BLOB), `G9 did not pull the blob: ${transport.pullLog}`);
});

test('G10: missing local last_seen_hash → blob pulled (treat as changed)', async () => {
  const { storage, transport, sync } = makeSync();
  await seedLocalCookie(storage, 's1'); // no last_seen_hash
  await seedRemoteCookie(transport, 's1', HASH_A);

  const result = await sync.checkAndSync();

  assert.equal(result, SyncResult.READY);
  assert.ok(transport.pullLog.includes(REMOTE_STAGING_BLOB), `G10 did not pull the blob: ${transport.pullLog}`);
});

test('G11: specifier mismatch → REAUTH_NEEDED even when hashes match', async () => {
  const { storage, transport, sync } = makeSync();
  await seedLocalCookie(storage, 's1', { last_seen_hash: HASH_A });
  await seedRemoteCookie(transport, 's2', HASH_A);

  const result = await sync.checkAndSync();

  assert.equal(result, SyncResult.REAUTH_NEEDED);
});

test('G12: differing-hash reconcile refreshes last_seen_hash', async () => {
  const { storage, transport, sync } = makeSync();
  await seedLocalCookie(storage, 's1', { last_seen_hash: HASH_A });
  await seedRemoteCookie(transport, 's1', HASH_B);

  await sync.checkAndSync();

  const local = await storage.get(LOCAL_COOKIE);
  assert.notEqual(local.last_seen_hash, HASH_A, 'G12 last_seen_hash was not refreshed');
  assert.ok(local.last_seen_hash, 'G12 last_seen_hash should be set');
});
