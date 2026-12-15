/**
 * seed_vault_test.mjs — SR-03 Phase 2 (RED): the new seed-vault module.
 *
 * The fix for SR-03 stops persisting the raw recovery seed under IndexedDB
 * key `phpoc_seed`. The source of truth becomes the genesis block's
 * `identity.recovery_seed_enc` envelope (already PDK-encrypted by
 * buildGenesisBlock). A new pure module `src/crypto/seed_vault.js` provides:
 *
 *   seedEnvelopeFromGenesis(genesisBlock)  → { identityPubKey, recoverySeedEnc } | null
 *   recoverSeedFromGenesis(crypto, passphrase, genesisBlock, iterations)
 *                                          → { seed, pdk }  (throws on failure)
 *
 * Module under test: ../src/crypto/seed_vault.js  (DOES NOT EXIST YET — RED)
 * Expected result: ALL Group A tests FAIL — classic RED phase of TDD.
 *
 * Group A (9 assertions):
 *   A1 correct passphrase recovers the seed (per-user salt)
 *   A2 wrong passphrase → throws "Incorrect passphrase" (fail-closed decrypt)
 *   A3 seedEnvelopeFromGenesis returns { identityPubKey, recoverySeedEnc }
 *   A4 seedEnvelopeFromGenesis returns null when the envelope is missing
 *   A5 legacy fixed-salt envelope still recovers (pub key present, fixed PDK)
 *   A6 missing envelope → throws "No recovery seed envelope"
 *   A7 empty passphrase → throws (never derives a key)
 *   A8 recovered seed matches the original and yields a 64-hex master key
 *   A9 recoverSeedFromGenesis returns the matched PDK (for token refresh)
 *
 * Usage:
 *   node test/seed_vault_test.mjs
 */

import { TestHelpers } from './test_helpers.mjs';
import {
  KeyedMockCrypto,
  buildGenesisEnvelope,
  MemoryStorage,
  sha256,
  PBKDF2_ITERATIONS,
} from './sr03_test_support.mjs';

const t = new TestHelpers();

// ── Defensive import (module does not exist yet — RED) ────────────────
let seedVault = null;
try {
  seedVault = await import('../src/crypto/seed_vault.js');
} catch {
  seedVault = null;
}

const hasVault = seedVault && typeof seedVault.recoverSeedFromGenesis === 'function';

const crypto = new KeyedMockCrypto();
const PASSPHRASE = 'CorrectHorseBatteryStaple42!';
const WRONG = 'totally-wrong-passphrase';
const SEED = 'test-seed-abc123';

/** Build a genesis envelope for the given passphrase. */
function envelopeFor(passphrase, opts = {}) {
  return buildGenesisEnvelope({ seed: SEED, passphrase, crypto, ...opts });
}

async function recover(passphrase, genesis) {
  return seedVault.recoverSeedFromGenesis(crypto, passphrase, genesis, PBKDF2_ITERATIONS);
}

// ══════════════════════════════════════════════════════════════════════
// Group A
// ══════════════════════════════════════════════════════════════════════

console.log('\n═══ Group A: seed_vault.js — recover seed from genesis envelope ═══');

// A1
{
  const genesis = envelopeFor(PASSPHRASE);
  if (hasVault) {
    try {
      const { seed } = await recover(PASSPHRASE, genesis);
      t.assertEq(seed, SEED, 'A1: correct passphrase recovers the seed (per-user salt)');
    } catch (err) {
      t.assert(false, `A1: correct passphrase recovers the seed: ${err.message}`);
    }
  } else {
    t.assert(false, 'A1: correct passphrase recovers the seed (RED — seed_vault missing)');
  }
}

// A2
{
  const genesis = envelopeFor(PASSPHRASE);
  if (hasVault) {
    try {
      await recover(WRONG, genesis);
      t.assert(false, 'A2: wrong passphrase → should throw');
    } catch (err) {
      t.assertEq(
        err.message,
        'Incorrect passphrase.',
        'A2: wrong passphrase → throws "Incorrect passphrase"',
      );
    }
  } else {
    t.assert(false, 'A2: wrong passphrase → throws "Incorrect passphrase" (RED — seed_vault missing)');
  }
}

// A3
{
  if (hasVault && typeof seedVault.seedEnvelopeFromGenesis === 'function') {
    const genesis = envelopeFor(PASSPHRASE);
    const env = seedVault.seedEnvelopeFromGenesis(genesis);
    t.assert(env !== null, 'A3.1: envelope is extracted from a valid genesis');
    t.assertEq(env.recoverySeedEnc, genesis.identity.recovery_seed_enc, 'A3.2: recoverySeedEnc matches');
    t.assertEq(env.identityPubKey, genesis.identity.identity_pub_key, 'A3.3: identityPubKey matches');
  } else {
    t.assert(false, 'A3.1: envelope is extracted from a valid genesis (RED)');
    t.assert(false, 'A3.2: recoverySeedEnc matches (RED)');
    t.assert(false, 'A3.3: identityPubKey matches (RED)');
  }
}

// A4
{
  if (hasVault && typeof seedVault.seedEnvelopeFromGenesis === 'function') {
    const genesis = buildGenesisEnvelope({
      seed: SEED, passphrase: PASSPHRASE, crypto, omitEnvelope: true,
    });
    t.assertEq(seedVault.seedEnvelopeFromGenesis(genesis), null, 'A4: missing envelope → null');
  } else {
    t.assert(false, 'A4: missing envelope → null (RED)');
  }
}

// A5
{
  const genesis = envelopeFor(PASSPHRASE, { fixedSalt: true });
  if (hasVault) {
    try {
      const { seed } = await recover(PASSPHRASE, genesis);
      t.assertEq(seed, SEED, 'A5: legacy fixed-salt envelope still recovers');
    } catch (err) {
      t.assert(false, `A5: legacy fixed-salt envelope still recovers: ${err.message}`);
    }
  } else {
    t.assert(false, 'A5: legacy fixed-salt envelope still recovers (RED)');
  }
}

// A6
{
  const genesis = buildGenesisEnvelope({
    seed: SEED, passphrase: PASSPHRASE, crypto, omitEnvelope: true,
  });
  if (hasVault) {
    try {
      await recover(PASSPHRASE, genesis);
      t.assert(false, 'A6: missing envelope → should throw');
    } catch (err) {
      t.assert(
        /no recovery seed envelope/i.test(err.message),
        'A6: missing envelope → throws "No recovery seed envelope"',
      );
    }
  } else {
    t.assert(false, 'A6: missing envelope → throws "No recovery seed envelope" (RED)');
  }
}

// A7
{
  const genesis = envelopeFor(PASSPHRASE);
  if (hasVault) {
    try {
      await recover('   ', genesis);
      t.assert(false, 'A7: empty passphrase → should throw');
    } catch {
      t.assert(true, 'A7: empty passphrase → throws (never derives a key)');
    }
  } else {
    t.assert(false, 'A7: empty passphrase → throws (RED)');
  }
}

// A8
{
  const genesis = envelopeFor(PASSPHRASE);
  if (hasVault) {
    try {
      const { seed } = await recover(PASSPHRASE, genesis);
      const mk = crypto.deriveMasterKey(seed);
      t.assertEq(seed, SEED, 'A8.1: recovered seed matches the original');
      t.assert(typeof mk === 'string' && mk.length === 64, 'A8.2: recovered seed yields a 64-hex master key');
    } catch (err) {
      t.assert(false, `A8: recovered seed matches + derives MK: ${err.message}`);
    }
  } else {
    t.assert(false, 'A8.1: recovered seed matches the original (RED)');
    t.assert(false, 'A8.2: recovered seed yields a 64-hex master key (RED)');
  }
}

// A9
{
  const genesis = envelopeFor(PASSPHRASE);
  if (hasVault) {
    try {
      const { pdk } = await recover(PASSPHRASE, genesis);
      const expectedPdk = crypto.derivePdkWithSalt(
        PASSPHRASE,
        crypto.derivePdkSalt(genesis.identity.identity_pub_key),
        PBKDF2_ITERATIONS,
      );
      t.assertEq(pdk, expectedPdk, 'A9: recoverSeedFromGenesis returns the matched PDK');
    } catch (err) {
      t.assert(false, `A9: returns matched PDK: ${err.message}`);
    }
  } else {
    t.assert(false, 'A9: recoverSeedFromGenesis returns the matched PDK (RED)');
  }
}

// ══════════════════════════════════════════════════════════════════════
// Summary
// ══════════════════════════════════════════════════════════════════════

const status = hasVault ? 'EXISTS (unexpected in RED phase)' : 'MISSING (expected — RED phase)';
const failures = t.summary(`seed_vault_test (module ${status})`);
console.log(`\nModule ../src/crypto/seed_vault.js: ${status}`);
process.exit(failures > 0 ? 1 : 0);
