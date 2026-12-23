/**
 * Cross-client ledger state check — E/F wiring (reconcile decision).
 *
 * Phase 2 (RED) tests. Blueprint: docs/planning/CROSS_CLIENT_LEDGER_STATE_CHECK_PHASE1.md
 *   Group E3/E4: Web handoff reconcile decision (warn-and-defer)
 *   Group F2/F3: auto_reconcile_ledger toggle gating
 *
 * Expected: RED — `reconcileAction` does not exist in `src/sync/hash_index.js` yet.
 */

import test from 'node:test';
import assert from 'node:assert';

import { reconcileAction } from '../src/sync/hash_index.js';

function state(forkType, { local = 2, remote = 2 } = {}) {
  return {
    remote_exists: true,
    in_sync: forkType === 'none',
    fork_type: forkType,
    fork_index: 1,
    local_count: local,
    remote_count: remote,
  };
}

test('E/F: reconcile decision + auto_reconcile toggle', async (t) => {
  await t.test('E3/F2: linear_remote → pull when auto', () => {
    assert.strictEqual(reconcileAction(state('linear_remote'), true), 'pull');
  });

  await t.test('F2: linear_local → push when auto', () => {
    assert.strictEqual(reconcileAction(state('linear_local'), true), 'push');
  });

  await t.test('E4: divergent → warn (never auto-merge)', () => {
    assert.strictEqual(reconcileAction(state('divergent'), true), 'warn');
  });

  await t.test('E4: genesis_mismatch → warn', () => {
    assert.strictEqual(reconcileAction(state('genesis_mismatch'), true), 'warn');
  });

  await t.test('F3: linear_remote → warn when toggle off', () => {
    assert.strictEqual(reconcileAction(state('linear_remote'), false), 'warn');
  });

  await t.test('F3: linear_local → warn when toggle off', () => {
    assert.strictEqual(reconcileAction(state('linear_local'), false), 'warn');
  });

  await t.test('in-sync → none', () => {
    assert.strictEqual(reconcileAction(state('none'), true), 'none');
  });

  await t.test('remote missing → none', () => {
    assert.strictEqual(
      reconcileAction({ remote_exists: false, in_sync: false }, true),
      'none',
    );
  });
});
