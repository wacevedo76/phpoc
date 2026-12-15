/**
 * sr03_export_auth_test.mjs — SR-03 Phase 2 (RED): export no longer reads the
 * raw seed from `phpoc_seed`.
 *
 * SR-03 fix for exportWithAuth(): recover the seed from the genesis
 * `identity.recovery_seed_enc` envelope (via crypto/seed_vault.js) instead of
 * reading the raw `phpoc_seed` key. A wrong passphrase must fail-closed
 * (decrypt fails ⇒ "Incorrect passphrase") and must never write a raw seed.
 *
 * Module under test: ../src/services/export_auth.js  (EXISTS — behavior must change)
 * Expected result: ALL tests FAIL in the RED phase (current code reads phpoc_seed).
 *
 * Group D (export): D1, D2, D9
 *
 * Usage:
 *   node test/sr03_export_auth_test.mjs
 */

import { TestHelpers } from './test_helpers.mjs';
import {
  KeyedMockCrypto,
  buildGenesisEnvelope,
  MemoryStorage,
  PBKDF2_ITERATIONS,
} from './sr03_test_support.mjs';

const t = new TestHelpers();

let exportWithAuth;
try {
  ({ exportWithAuth } = await import('../src/services/export_auth.js'));
} catch {
  exportWithAuth = undefined;
}

const crypto = new KeyedMockCrypto();
const PASSPHRASE = 'CorrectHorseBatteryStaple42!';
const WRONG = 'totally-wrong-passphrase';
const SEED = 'test-seed-abc123';

const STORED_HASH_KEY = 'phpoc_passphrase_hash';
const BLOCKS_KEY = 'ledger:blocks';

/** Build genesis + storage, optionally with a stale raw seed, and the correct passphrase hash. */
function setupExport({ staleSeed = null } = {}) {
  const genesis = buildGenesisEnvelope({ seed: SEED, passphrase: PASSPHRASE, crypto });
  const storage = new MemoryStorage({ [BLOCKS_KEY]: [genesis] });

  // Correct per-user-salt passphrase hash, so exportWithAuth's storedHash path
  // validates the RECOVERED seed (not a raw phpoc_seed read).
  const pdk = crypto.derivePdkWithSalt(
    PASSPHRASE,
    crypto.derivePdkSalt(genesis.identity.identity_pub_key),
    PBKDF2_ITERATIONS,
  );
  storage.data.set(STORED_HASH_KEY, crypto.sha256(pdk + ':' + SEED));

  if (staleSeed !== null) {
    storage.data.set('phpoc_seed', staleSeed);
  }

  return { genesis, storage, blocks: [genesis] };
}

// ══════════════════════════════════════════════════════════════════════
// Group D (export)
// ══════════════════════════════════════════════════════════════════════

console.log('\n═══ Group D (export): exportWithAuth recovers seed from genesis ═══');

// D1 — correct passphrase succeeds with NO raw seed in storage
{
  const { storage, blocks } = setupExport();
  if (typeof exportWithAuth === 'function') {
    try {
      const result = await exportWithAuth({ crypto, storage, passphrase: PASSPHRASE, blocks });
      t.assert(result && result.blob, 'D1.1: correct passphrase → export succeeds (blob returned)');
      t.assert(!storage.touchedRawSeedKey(),
        'D1.2: export never read or wrote the raw `phpoc_seed` key');
    } catch (err) {
      t.assert(false, `D1.1: correct passphrase → export succeeds: ${err.message}`);
      t.assert(false, `D1.2: export never read/wrote phpoc_seed: ${err.message}`);
    }
  } else {
    t.assert(false, 'D1.1: correct passphrase → export succeeds (RED — exportWithAuth missing)');
    t.assert(false, 'D1.2: export never read/wrote phpoc_seed (RED)');
  }
}

// D2 — wrong passphrase → "Incorrect passphrase" (fail-closed), no raw seed written
{
  const { storage, blocks } = setupExport();
  if (typeof exportWithAuth === 'function') {
    try {
      await exportWithAuth({ crypto, storage, passphrase: WRONG, blocks });
      t.assert(false, 'D2.1: wrong passphrase → should throw');
    } catch (err) {
      t.assertEq(err.message, 'Incorrect passphrase.', 'D2.1: wrong passphrase → "Incorrect passphrase"');
    }
    t.assert(!storage.touchedRawSeedKey(),
      'D2.2: wrong passphrase → no read/write of the raw `phpoc_seed` key');
  } else {
    t.assert(false, 'D2.1: wrong passphrase → "Incorrect passphrase" (RED)');
    t.assert(false, 'D2.2: wrong passphrase → no read/write of phpoc_seed (RED)');
  }
}

// D9 — stale raw seed present → envelope is preferred (raw key ignored)
{
  const { storage, blocks } = setupExport({ staleSeed: 'stale-raw-seed-that-should-be-ignored' });
  if (typeof exportWithAuth === 'function') {
    try {
      const result = await exportWithAuth({ crypto, storage, passphrase: PASSPHRASE, blocks });
      t.assert(result && result.blob,
        'D9.1: stale raw seed present → export still succeeds using the genesis envelope');
      t.assert(!storage.reads.includes('phpoc_seed'),
        'D9.2: stale raw seed was never read (envelope preferred over raw key)');
    } catch (err) {
      t.assert(false, `D9.1: stale raw seed present → export uses envelope: ${err.message}`);
      t.assert(false, `D9.2: stale raw seed was never read: ${err.message}`);
    }
  } else {
    t.assert(false, 'D9.1: stale raw seed present → export uses envelope (RED)');
    t.assert(false, 'D9.2: stale raw seed was never read (RED)');
  }
}

// ══════════════════════════════════════════════════════════════════════
// Summary
// ══════════════════════════════════════════════════════════════════════

const status = typeof exportWithAuth === 'function' ? 'EXISTS' : 'MISSING';
const failures = t.summary(`sr03_export_auth_test (module ${status})`);
console.log(`\nExpected RED: export_auth.js still reads phpoc_seed.`);
process.exit(failures > 0 ? 1 : 0);
