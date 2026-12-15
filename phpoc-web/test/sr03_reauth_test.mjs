/**
 * sr03_reauth_test.mjs — SR-03 Phase 2 (RED): re-auth no longer reads the raw
 * seed from `phpoc_seed`.
 *
 * SR-03 fix for performReauth(): recover the seed from the genesis
 * `identity.recovery_seed_enc` envelope (via crypto/seed_vault.js) instead of
 * reading the raw `phpoc_seed` key. A wrong passphrase must fail-closed
 * (decrypt fails ⇒ "Incorrect passphrase") and must never write a raw seed.
 *
 * Module under test: ../src/sync/reauth.js  (EXISTS — behavior must change)
 * Expected result: ALL tests FAIL in the RED phase (current code reads phpoc_seed).
 *
 * Group D (reauth): D3, D4, D9
 *
 * Usage:
 *   node test/sr03_reauth_test.mjs
 */

import { TestHelpers } from './test_helpers.mjs';
import {
  KeyedMockCrypto,
  buildGenesisEnvelope,
  MemoryStorage,
  PBKDF2_ITERATIONS,
} from './sr03_test_support.mjs';

const t = new TestHelpers();

let performReauth;
try {
  ({ performReauth } = await import('../src/sync/reauth.js'));
} catch {
  performReauth = undefined;
}

const crypto = new KeyedMockCrypto();
const PASSPHRASE = 'CorrectHorseBatteryStaple42!';
const WRONG = 'totally-wrong-passphrase';
const SEED = 'test-seed-abc123';
const BLOCKS_KEY = 'ledger:blocks';

/** Build a sync mock that records the MK it was handed. */
function makeSync() {
  const calls = [];
  return {
    calls,
    async _reconcileAndClaim(mk) {
      calls.push(mk);
      return 'READY';
    },
  };
}

function setupReauth({ staleSeed = null } = {}) {
  const genesis = buildGenesisEnvelope({ seed: SEED, passphrase: PASSPHRASE, crypto });
  const storage = new MemoryStorage({ [BLOCKS_KEY]: [genesis] });
  if (staleSeed !== null) {
    storage.data.set('phpoc_seed', staleSeed);
  }
  return { genesis, storage };
}

// ══════════════════════════════════════════════════════════════════════
// Group D (reauth)
// ══════════════════════════════════════════════════════════════════════

console.log('\n═══ Group D (reauth): performReauth recovers seed from genesis ═══');

// D3 — correct passphrase → success, MK set, reconcile called, no raw seed
{
  const { storage } = setupReauth();
  const sync = makeSync();
  if (typeof performReauth === 'function') {
    try {
      const result = await performReauth(PASSPHRASE, storage, crypto, sync, PBKDF2_ITERATIONS);
      t.assertEq(result.success, true, 'D3.1: correct passphrase → success: true');
      t.assertEq(result.genesisMismatch, false, 'D3.2: genesisMismatch is false');
      t.assert(crypto.getMasterKey() !== null, 'D3.3: master key was set on the crypto service');
      t.assertEq(sync.calls.length, 1, 'D3.4: _reconcileAndClaim was called exactly once');
      t.assert(!storage.touchedRawSeedKey(),
        'D3.5: reauth never read or wrote the raw `phpoc_seed` key');
    } catch (err) {
      t.assert(false, `D3.1: correct passphrase → success: ${err.message}`);
      t.assert(false, 'D3.2: genesisMismatch is false');
      t.assert(false, 'D3.3: master key was set');
      t.assert(false, 'D3.4: _reconcileAndClaim was called once');
      t.assert(false, 'D3.5: reauth never read/wrote phpoc_seed');
    }
  } else {
    t.assert(false, 'D3.1: correct passphrase → success (RED — performReauth missing)');
    t.assert(false, 'D3.2: genesisMismatch is false (RED)');
    t.assert(false, 'D3.3: master key was set (RED)');
    t.assert(false, 'D3.4: _reconcileAndClaim was called once (RED)');
    t.assert(false, 'D3.5: reauth never read/wrote phpoc_seed (RED)');
  }
}

// D4 — wrong passphrase → "Incorrect passphrase", MK not set, no raw seed written
{
  const { storage } = setupReauth();
  const sync = makeSync();
  const freshCrypto = new KeyedMockCrypto();
  if (typeof performReauth === 'function') {
    try {
      await performReauth(WRONG, storage, freshCrypto, sync, PBKDF2_ITERATIONS);
      t.assert(false, 'D4.1: wrong passphrase → should throw');
    } catch (err) {
      t.assertEq(err.message, 'Incorrect passphrase.', 'D4.1: wrong passphrase → "Incorrect passphrase"');
    }
    t.assert(freshCrypto.getMasterKey() === null, 'D4.2: master key was NOT set on failure');
    t.assertEq(sync.calls.length, 0, 'D4.3: _reconcileAndClaim was NOT called');
    t.assert(!storage.touchedRawSeedKey(),
      'D4.4: wrong passphrase → no read/write of the raw `phpoc_seed` key');
  } else {
    t.assert(false, 'D4.1: wrong passphrase → "Incorrect passphrase" (RED)');
    t.assert(false, 'D4.2: master key was NOT set on failure (RED)');
    t.assert(false, 'D4.3: _reconcileAndClaim was NOT called (RED)');
    t.assert(false, 'D4.4: wrong passphrase → no read/write of phpoc_seed (RED)');
  }
}

// D9 — stale raw seed present → envelope preferred (raw key ignored)
{
  const { storage } = setupReauth({ staleSeed: 'stale-raw-seed-that-should-be-ignored' });
  const sync = makeSync();
  const freshCrypto = new KeyedMockCrypto();
  if (typeof performReauth === 'function') {
    try {
      const result = await performReauth(PASSPHRASE, storage, freshCrypto, sync, PBKDF2_ITERATIONS);
      t.assertEq(result.success, true,
        'D9.1: stale raw seed present → reauth succeeds using the genesis envelope');
      // The MK handed to reconcile must be derived from the ENVELOPE seed
      // (not the stale raw seed), proving the envelope was preferred.
      t.assertEq(sync.calls[0], freshCrypto.deriveMasterKey(SEED),
        'D9.1b: reconcile used the envelope-derived MK (raw key ignored)');
      t.assert(!storage.reads.includes('phpoc_seed'),
        'D9.2: stale raw seed was never read (envelope preferred over raw key)');
    } catch (err) {
      t.assert(false, `D9.1: stale raw seed present → reauth uses envelope: ${err.message}`);
      t.assert(false, `D9.1b: reconcile used the envelope-derived MK: ${err.message}`);
      t.assert(false, `D9.2: stale raw seed was never read: ${err.message}`);
    }
  } else {
    t.assert(false, 'D9.1: stale raw seed present → reauth uses envelope (RED)');
    t.assert(false, 'D9.2: stale raw seed was never read (RED)');
  }
}

// ══════════════════════════════════════════════════════════════════════
// Summary
// ══════════════════════════════════════════════════════════════════════

const status = typeof performReauth === 'function' ? 'EXISTS' : 'MISSING';
const failures = t.summary(`sr03_reauth_test (module ${status})`);
console.log(`\nExpected RED: reauth.js still reads phpoc_seed.`);
process.exit(failures > 0 ? 1 : 0);
