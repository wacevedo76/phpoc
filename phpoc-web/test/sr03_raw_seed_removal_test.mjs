/**
 * sr03_raw_seed_removal_test.mjs — SR-03 Phase 2 (RED): static invariant guard.
 *
 * SR-03 requires that NO web source file persists or logs the raw recovery
 * seed under the IndexedDB key `phpoc_seed`. This test statically scans the
 * modules that today read/write/log that key and asserts the offending
 * patterns are gone. It also asserts the debug `console.log` of the raw seed
 * is removed.
 *
 * Groups covered:
 *   E (debug console.log removal)  → E1, E2, E3
 *   B/C (login + write-path invariant)  → "no STORED_SEED_KEY/SEED_KEY constant"
 *   F (detectExistingData keys off committed chain)  → "no k === STORED_SEED_KEY"
 *
 * Expected result: ALL tests FAIL in the RED phase (patterns still present).
 *
 * Usage:
 *   node test/sr03_raw_seed_removal_test.mjs
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { TestHelpers } from './test_helpers.mjs';

const t = new TestHelpers();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(__dirname, '..', 'src');

function read(rel) {
  try {
    return readFileSync(path.join(SRC, rel), 'utf8');
  } catch {
    return null;
  }
}

function assertAbsent(source, pattern, label) {
  if (source === null) {
    t.assert(false, `${label} (file unreadable)`);
  } else {
    t.assert(!source.includes(pattern), `${label}`);
  }
}

const devmode = read('context/DevModeContext.jsx');
const exportAuth = read('services/export_auth.js');
const reauth = read('sync/reauth.js');
const rekey = read('services/rekey_service.js');

// ══════════════════════════════════════════════════════════════════════
// Group E — debug console.log removal
// ══════════════════════════════════════════════════════════════════════

console.log('\n═══ Group E: no debug logging of the raw seed ═══');

assertAbsent(
  devmode,
  "console.log('phpoc_seed:",
  'E1/E2/E3: DevModeContext no longer logs the raw phpoc_seed value',
);

// ══════════════════════════════════════════════════════════════════════
// Group B/C — no STORED_SEED_KEY / SEED_KEY constant (login + write paths)
// ══════════════════════════════════════════════════════════════════════

console.log('\n═══ Group B/C: no raw-seed constant, read, or write ═══');

assertAbsent(
  devmode,
  "STORED_SEED_KEY = 'phpoc_seed'",
  'B/C: DevModeContext no longer defines the phpoc_seed storage key',
);
assertAbsent(
  exportAuth,
  "SEED_KEY = 'phpoc_seed'",
  'B/C: export_auth.js no longer defines the phpoc_seed storage key',
);
assertAbsent(
  reauth,
  "storage.get('phpoc_seed')",
  'B/C: reauth.js no longer reads the raw phpoc_seed key',
);
assertAbsent(
  rekey,
  "STORED_SEED_KEY = 'phpoc_seed'",
  'B/C: rekey_service.js no longer defines the phpoc_seed storage key',
);

// ══════════════════════════════════════════════════════════════════════
// Group F — detectExistingData keys off the committed chain, not the seed
// ══════════════════════════════════════════════════════════════════════

console.log('\n═══ Group F: detectExistingData keys off the committed chain ═══');

assertAbsent(
  devmode,
  'k === STORED_SEED_KEY',
  'F: detectExistingData no longer keys off the raw seed (uses ledger:blocks)',
);

// ══════════════════════════════════════════════════════════════════════
// Summary
// ══════════════════════════════════════════════════════════════════════

const failures = t.summary('sr03_raw_seed_removal_test');
console.log('\nExpected RED: all six raw-seed patterns are still present in source.');
process.exit(failures > 0 ? 1 : 0);
