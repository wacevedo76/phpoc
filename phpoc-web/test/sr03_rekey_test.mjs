/**
 * sr03_rekey_test.mjs — SR-03 Phase 2 (RED): re-key no longer reads or writes
 * the raw seed under `phpoc_seed`.
 *
 * SR-03 fix for RekeyService: recover the OLD seed from the genesis
 * `identity.recovery_seed_enc` envelope instead of `phpoc_seed`, and stop
 * writing the NEW seed to `phpoc_seed` (the new seed is already persisted in
 * the rewritten genesis envelope by _rebuildChain).
 *
 * Module under test: ../src/services/rekey_service.js  (EXISTS — behavior must change)
 * Expected result: ALL tests FAIL in the RED phase (current code reads phpoc_seed).
 *
 * Group D (rekey): D5, D6, D7, D8
 *
 * Usage:
 *   node test/sr03_rekey_test.mjs
 */

import { TestHelpers } from './test_helpers.mjs';
import {
  KeyedMockCrypto,
  buildGenesisEnvelope,
  MemoryStorage,
  PBKDF2_ITERATIONS,
} from './sr03_test_support.mjs';

const t = new TestHelpers();

let RekeyService;
try {
  ({ RekeyService } = await import('../src/services/rekey_service.js'));
} catch {
  RekeyService = undefined;
}

const OLD_PASSPHRASE = 'OldCorrectHorseBatteryStaple42!';
const NEW_PASSPHRASE = 'NewCorrectHorseBatteryStaple99!';
const OLD_SEED = 'old-seed-value-111';
const NEW_SEED = 'new-seed-value-222';
const BLOCKS_KEY = 'ledger:blocks';
const BACKUP_KEY_PREFIX = 'phpoc_rekey_backup:';

function setupRekey() {
  const crypto = new KeyedMockCrypto();
  const genesis = buildGenesisEnvelope({ seed: OLD_SEED, passphrase: OLD_PASSPHRASE, crypto });
  const storage = new MemoryStorage({ [BLOCKS_KEY]: [genesis] });

  // R1 gate: an unlocked session (cached MK) is required.
  crypto.setMasterKey(crypto.deriveMasterKey(OLD_SEED));

  const service = new RekeyService({ crypto, storage, sync: null });
  return { crypto, storage, genesis, service };
}

// ══════════════════════════════════════════════════════════════════════
// Group D (rekey)
// ══════════════════════════════════════════════════════════════════════

console.log('\n═══ Group D (rekey): RekeyService recovers seed from genesis ═══');

let rekeyResult = null;
let rekeyError = null;
let ctx = null;

{
  ctx = setupRekey();
  const { crypto, storage, genesis, service } = ctx;
  if (typeof RekeyService === 'function') {
    try {
      rekeyResult = await service.rekey({
        oldPassphrase: OLD_PASSPHRASE,
        newPassphrase: NEW_PASSPHRASE,
        newSeed: NEW_SEED,
      });
    } catch (err) {
      rekeyError = err;
    }

    // D5 — rekey succeeds with NO raw seed in storage (recovers from genesis)
    t.assert(rekeyError === null, `D5: rekey succeeds without a raw seed (${rekeyError ? rekeyError.message : 'ok'})`);

    // D6 — no raw seed written, and the new envelope holds the new seed
    const rawSeed = await storage.get('phpoc_seed');
    t.assert(rawSeed === null || rawSeed === undefined, 'D6.1: no `phpoc_seed` was written');
    t.assert(!storage.writes.includes('phpoc_seed'), 'D6.2: `phpoc_seed` was never written');
    if (rekeyError === null) {
      const newGenesis = (await storage.get(BLOCKS_KEY))[0];
      const newPdk = crypto.derivePdkWithSalt(
        NEW_PASSPHRASE,
        crypto.derivePdkSalt(newGenesis.identity.identity_pub_key),
        PBKDF2_ITERATIONS,
      );
      const recovered = crypto.decrypt(newGenesis.identity.recovery_seed_enc, newPdk);
      t.assertEq(recovered, NEW_SEED, 'D6.3: new genesis envelope decrypts to the new seed');
    } else {
      t.assert(false, 'D6.3: new genesis envelope decrypts to the new seed');
    }

    // D7 — backup was written and holds the recovered OLD seed (not null)
    const backupKey = [...storage.data.keys()].find((k) => k.startsWith(BACKUP_KEY_PREFIX));
    t.assert(backupKey !== undefined, 'D7.1: a recovery backup was written');
    if (backupKey !== undefined) {
      const backup = storage.data.get(backupKey);
      t.assertEq(backup.seed, OLD_SEED, 'D7.2: backup holds the recovered old seed');
    } else {
      t.assert(false, 'D7.2: backup holds the recovered old seed');
    }

    // D8 — after rekey, the envelope unlocks with the NEW passphrase
    if (rekeyError === null) {
      const newGenesis = (await storage.get(BLOCKS_KEY))[0];
      const newPdk = crypto.derivePdkWithSalt(
        NEW_PASSPHRASE,
        crypto.derivePdkSalt(newGenesis.identity.identity_pub_key),
        PBKDF2_ITERATIONS,
      );
      let recoveredNew = null;
      try {
        recoveredNew = crypto.decrypt(newGenesis.identity.recovery_seed_enc, newPdk);
      } catch { /* wrong key */ }
      t.assertEq(recoveredNew, NEW_SEED, 'D8: envelope re-encrypted under the new passphrase');
    } else {
      t.assert(false, 'D8: envelope re-encrypted under the new passphrase');
    }
  } else {
    t.assert(false, 'D5: rekey succeeds without a raw seed (RED — RekeyService missing)');
    t.assert(false, 'D6.1: no `phpoc_seed` was written (RED)');
    t.assert(false, 'D6.2: `phpoc_seed` was never written (RED)');
    t.assert(false, 'D6.3: new genesis envelope decrypts to the new seed (RED)');
    t.assert(false, 'D7.1: a recovery backup was written (RED)');
    t.assert(false, 'D7.2: backup holds the recovered old seed (RED)');
    t.assert(false, 'D8: envelope re-encrypted under the new passphrase (RED)');
  }
}

// ══════════════════════════════════════════════════════════════════════
// Summary
// ══════════════════════════════════════════════════════════════════════

const status = typeof RekeyService === 'function' ? 'EXISTS' : 'MISSING';
const failures = t.summary(`sr03_rekey_test (module ${status})`);
console.log(`\nExpected RED: rekey_service.js still reads/writes phpoc_seed.`);
process.exit(failures > 0 ? 1 : 0);
