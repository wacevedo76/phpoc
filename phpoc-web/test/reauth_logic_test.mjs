/**
 * reauth_logic_test.mjs — Re-auth logic unit tests.
 *
 * Tests the pure performReauth() function that drives the
 * ReauthOverlay component: recover seed from genesis envelope → derive MK →
 * _reconcileAndClaim → success.
 *
 * SR-03: performReauth no longer reads the raw `phpoc_seed` key — it recovers
 * the seed from the genesis `identity.recovery_seed_enc` envelope (fail-closed:
 * a wrong passphrase ⇒ wrong PDK ⇒ decrypt() throws "Incorrect passphrase.").
 *
 * Usage:
 *   node test/reauth_logic_test.mjs
 */

import { TestHelpers } from './test_helpers.mjs';
import {
  KeyedMockCrypto,
  buildGenesisEnvelope,
  MemoryStorage,
  PBKDF2_ITERATIONS,
} from './sr03_test_support.mjs';

const t = new TestHelpers();

// ══════════════════════════════════════════════════════════════════════
// Mock helpers
// ══════════════════════════════════════════════════════════════════════

const SEED = 'test-seed-abc123';
const PASSPHRASE = 'correct-pass';

function createMockStorage({ seed = SEED, passphrase = PASSPHRASE, withStaleRawSeed = false } = {}) {
  const crypto = new KeyedMockCrypto();
  const genesis = buildGenesisEnvelope({ seed, passphrase, crypto });
  const initial = { 'ledger:blocks': [genesis] };
  if (withStaleRawSeed) initial['phpoc_seed'] = seed;
  return new MemoryStorage(initial);
}

function createMockCrypto() {
  return new KeyedMockCrypto();
}

function createMockSync({ reconcileShouldThrow = false } = {}) {
  let reconcileCalls = [];
  return {
    reconcileCalls,
    _reconcileAndClaim: async (mk) => {
      reconcileCalls.push(mk);
      if (reconcileShouldThrow) throw new Error('Reconcile failed: network error');
      return 'READY';
    },
    checkAndSync: async () => 'READY',
  };
}

// ══════════════════════════════════════════════════════════════════════
// performReauth(passphrase, storage, crypto, sync, iterations)
//
// The core re-auth function that the ReauthOverlay calls on submit.
//   1. Reads the genesis block, recovers the seed from its envelope
//   2. Derives master key via crypto.deriveMasterKey(seed)
//   3. Sets master key on crypto service
//   4. Calls sync._reconcileAndClaim(mk) to pull/merge/push/create cookie
//   5. Returns { success: true } on success
//   6. Throws with user-facing message on failure
// ══════════════════════════════════════════════════════════════════════

// Dynamic import of the module under test
let performReauth;
try {
  const mod = await import('../src/sync/reauth.js');
  performReauth = mod.performReauth;
} catch {
  performReauth = null;
}

// ══════════════════════════════════════════════════════════════════════
// Group A: Happy path — successful re-auth
// ══════════════════════════════════════════════════════════════════════

console.log('\n=== Group A: Happy Path ===');

// A1. Valid passphrase + envelope → recover seed → derive MK → reconcile → success
{
  if (!performReauth) {
    t.assert(false, 'A1. performReauth exists (RED — not yet implemented)');
  } else {
    const storage = createMockStorage();
    const crypto = createMockCrypto();
    const sync = createMockSync();
    const result = await performReauth(PASSPHRASE, storage, crypto, sync, PBKDF2_ITERATIONS);
    t.assert(result.success === true, 'A1a. returns { success: true }');
    t.assert(crypto.hasMasterKey(), 'A1b. master key is cached after re-auth');
    t.assertEq(sync.reconcileCalls.length, 1, 'A1c. _reconcileAndClaim called exactly once');
    t.assert(
      sync.reconcileCalls[0] === crypto.deriveMasterKey(SEED),
      'A1d. _reconcileAndClaim called with envelope-derived master key',
    );
  }
}

// A2. MK is set on crypto before reconcile
{
  if (!performReauth) {
    t.assert(false, 'A2. MK set before reconcile (RED — not yet implemented)');
  } else {
    const storage = createMockStorage({ seed: 'seed-xyz-123456' });
    const crypto = createMockCrypto();

    // Track whether setMasterKey was called before _reconcileAndClaim.
    // Use Object.create so prototype methods (derivePdkSalt/decrypt/…) survive.
    const callOrder = [];
    const wrappedCrypto = Object.create(crypto);
    wrappedCrypto.setMasterKey = (mk) => {
      callOrder.push('setMK');
      crypto.setMasterKey(mk);
    };
    const wrappedSync = {
      reconcileCalls: [],
      _reconcileAndClaim: async (mk) => {
        callOrder.push('reconcile');
        wrappedSync.reconcileCalls.push(mk);
        return 'READY';
      },
    };

    await performReauth(PASSPHRASE, storage, wrappedCrypto, wrappedSync, PBKDF2_ITERATIONS);
    t.assertEq(callOrder[0], 'setMK', 'A2a. setMasterKey called before _reconcileAndClaim');
    t.assertEq(callOrder[1], 'reconcile', 'A2b. _reconcileAndClaim called after setMasterKey');
  }
}

// ══════════════════════════════════════════════════════════════════════
// Group B: Error paths
// ══════════════════════════════════════════════════════════════════════

console.log('\n=== Group B: Error Paths ===');

// B1. No envelope in storage → throws descriptive error
{
  if (!performReauth) {
    t.assert(false, 'B1. no envelope → error (RED — not yet implemented)');
  } else {
    const storage = new MemoryStorage(); // no ledger:blocks → no envelope
    const crypto = createMockCrypto();
    const sync = createMockSync();
    try {
      await performReauth(PASSPHRASE, storage, crypto, sync, PBKDF2_ITERATIONS);
      t.assert(false, 'B1a. should throw when no envelope in storage');
    } catch (err) {
      t.assert(
        err.message.toLowerCase().includes('seed') || err.message.toLowerCase().includes('recovery') || err.message.toLowerCase().includes('envelope'),
        'B1a. error message mentions seed/recovery/envelope'
      );
      t.assert(!crypto.hasMasterKey(), 'B1b. MK is NOT cached after failed re-auth');
    }
  }
}

// B2. Wrong passphrase → recovery fails closed → "Incorrect passphrase."
{
  if (!performReauth) {
    t.assert(false, 'B2. wrong passphrase → error (RED — not yet implemented)');
  } else {
    const storage = createMockStorage(); // envelope for PASSPHRASE
    const crypto = createMockCrypto();
    const sync = createMockSync();
    try {
      await performReauth('wrong-pass', storage, crypto, sync, PBKDF2_ITERATIONS);
      t.assert(false, 'B2a. should throw on wrong passphrase');
    } catch (err) {
      t.assert(
        err.message.toLowerCase().includes('passphrase') || err.message.toLowerCase().includes('incorrect'),
        'B2a. error message mentions passphrase/incorrect'
      );
      t.assert(!crypto.hasMasterKey(), 'B2b. MK is NOT cached after failed auth');
      t.assertEq(sync.reconcileCalls.length, 0, 'B2c. _reconcileAndClaim NOT called on auth failure');
    }
  }
}

// B3. Reconcile fails → error propagated, MK cleared
{
  if (!performReauth) {
    t.assert(false, 'B3. reconcile fails → error (RED — not yet implemented)');
  } else {
    const storage = createMockStorage({ seed: 'seed-456-7890' });
    const crypto = createMockCrypto();
    const sync = createMockSync({ reconcileShouldThrow: true });
    try {
      await performReauth(PASSPHRASE, storage, crypto, sync, PBKDF2_ITERATIONS);
      t.assert(false, 'B3a. should throw on reconcile failure');
    } catch (err) {
      t.assert(
        err.message.toLowerCase().includes('sync') || err.message.toLowerCase().includes('network') || err.message.toLowerCase().includes('reconcil'),
        'B3a. error message mentions sync/reconcile/network'
      );
      // MK should be cleared on reconcile failure so the user can retry
      t.assert(!crypto.hasMasterKey(), 'B3b. MK is cleared after failed reconcile');
    }
  }
}

// B4. Empty passphrase → throws before any crypto work
{
  if (!performReauth) {
    t.assert(false, 'B4. empty passphrase → error (RED — not yet implemented)');
  } else {
    const storage = createMockStorage({ seed: 'seed-789-0123' });
    const crypto = createMockCrypto();
    const sync = createMockSync();
    try {
      await performReauth('   ', storage, crypto, sync, PBKDF2_ITERATIONS);
      t.assert(false, 'B4a. should throw on empty passphrase');
    } catch (err) {
      t.assert(
        err.message.toLowerCase().includes('empty') || err.message.toLowerCase().includes('passphrase'),
        'B4a. error message mentions empty/passphrase'
      );
      t.assertEq(sync.reconcileCalls.length, 0, 'B4b. _reconcileAndClaim NOT called for empty passphrase');
    }
  }
}

// ══════════════════════════════════════════════════════════════════════
// Group C: State hygiene
// ══════════════════════════════════════════════════════════════════════

console.log('\n=== Group C: State Hygiene ===');

// C1. Previous MK cleared before setting new one
{
  if (!performReauth) {
    t.assert(false, 'C1. previous MK cleared (RED — not yet implemented)');
  } else {
    const storage = createMockStorage({ seed: 'seed-c1-123456' });
    const crypto = createMockCrypto();
    crypto.setMasterKey('stale-old-mk');
    const sync = createMockSync();

    t.assert(crypto.hasMasterKey(), 'C1a. stale MK present before re-auth');
    await performReauth(PASSPHRASE, storage, crypto, sync, PBKDF2_ITERATIONS);
    const currentMk = crypto.getMasterKey();
    t.assertNeq(currentMk, 'stale-old-mk', 'C1b. stale MK replaced with new derived key');
    t.assert(currentMk === crypto.deriveMasterKey('seed-c1-123456'), 'C1c. new MK derived from envelope seed');
  }
}

// C2. Successful re-auth does NOT write or read the raw seed key (SR-03)
{
  if (!performReauth) {
    t.assert(false, 'C2. no raw seed read/write (RED — not yet implemented)');
  } else {
    const storage = createMockStorage({ seed: 'seed-c2-123456' });
    const crypto = createMockCrypto();
    const sync = createMockSync();

    await performReauth(PASSPHRASE, storage, crypto, sync, PBKDF2_ITERATIONS);
    t.assert(crypto.hasMasterKey(), 'C2a. MK is cached after successful re-auth');

    // SR-03: the seed lives only in the genesis envelope — never as `phpoc_seed`.
    t.assert(!storage.reads.includes('phpoc_seed'), 'C2b. reauth never read the raw `phpoc_seed` key');
    t.assert(!storage.writes.includes('phpoc_seed'), 'C2c. reauth never wrote the raw `phpoc_seed` key');

    const blocks = await storage.get('ledger:blocks');
    t.assert(blocks && blocks[0] && blocks[0].identity.recovery_seed_enc, 'C2d. seed envelope preserved after re-auth');
  }
}

// ══════════════════════════════════════════════════════════════════════
// Summary
// ══════════════════════════════════════════════════════════════════════

console.log(`\nTests: ${t.passed} passed, ${t.failed} failed`);
if (t.errors.length > 0) {
  console.log('Failures:');
  t.errors.forEach((e) => console.log(`  - ${e}`));
}
process.exit(t.failed > 0 ? 1 : 0);
