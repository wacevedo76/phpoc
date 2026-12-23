/**
 * Cross-client ledger state check — Web `checkLedgerState`.
 *
 * Phase 2 (RED) tests. Blueprint: docs/planning/CROSS_CLIENT_LEDGER_STATE_CHECK_PHASE1.md
 *   Group B: result shape + existence semantics
 *   Group C: divergence detection (stale cases)
 *   Group D: side-effect-free / warn-and-defer
 *
 * Expected: RED — `checkLedgerState` does not exist in `src/sync/hash_index.js`
 * yet (module-load failure on the named import). Phase 3 adds it (composes
 * `buildHashIndex` + `compareHashIndexes`, maps camelCase → snake_case).
 */

import test from 'node:test';
import assert from 'node:assert';
import { createHash } from 'node:crypto';

import { checkLedgerState } from '../src/sync/hash_index.js';

const HASH_INDEX_JSON = 'ledger/hash_index.json';
const HASH_INDEX_SHA256 = 'ledger/hash_index.sha256';

const CANONICAL_KEYS = [
  'remote_exists', 'in_sync', 'fork_type', 'fork_index',
  'local_count', 'remote_count',
];

/** Local chain whose buildHashIndex output is ['g', 'a']. */
function localChain() {
  return [
    { type: 'genesis', block_hash: 'g' },
    { type: 'day', day_hash: 'a' },
  ];
}

function fakeTransport(hashes, { tampered = false, missing = false } = {}) {
  const pulled = [];
  const json = JSON.stringify(hashes);
  const digest = tampered
    ? '0'.repeat(64)
    : createHash('sha256').update(json).digest('hex');
  return {
    pulled,
    async pull(path) {
      pulled.push(path);
      if (missing) return null;
      if (path === HASH_INDEX_JSON) return new TextEncoder().encode(json);
      if (path === HASH_INDEX_SHA256) return new TextEncoder().encode(digest);
      return null;
    },
  };
}

test('B: checkLedgerState result shape + existence', async (t) => {
  await t.test('B1: result has exactly the 6 canonical keys', async () => {
    const r = await checkLedgerState(fakeTransport(['g']), localChain());
    assert.deepStrictEqual(Object.keys(r).sort(), CANONICAL_KEYS.slice().sort());
  });

  await t.test('B2: no transport → remote_exists=false, fork_type=null', async () => {
    const r = await checkLedgerState(fakeTransport(['g'], { missing: true }), localChain());
    assert.strictEqual(r.remote_exists, false);
    assert.strictEqual(r.fork_type, null);
    assert.strictEqual(r.remote_count, 0);
    assert.strictEqual(r.in_sync, false);
  });

  await t.test('B3: hash_index missing → remote_exists=false', async () => {
    const r = await checkLedgerState(fakeTransport(['g'], { missing: true }), localChain());
    assert.strictEqual(r.remote_exists, false);
    assert.strictEqual(r.fork_type, null);
  });

  await t.test('B4: hash_index present → remote_exists=true', async () => {
    const r = await checkLedgerState(fakeTransport(['g', 'a']), localChain());
    assert.strictEqual(r.remote_exists, true);
  });

  await t.test('B5: tampered sha256 → remote_exists=false', async () => {
    const r = await checkLedgerState(fakeTransport(['g'], { tampered: true }), localChain());
    assert.strictEqual(r.remote_exists, false);
  });

  await t.test('B6: in_sync ⟺ fork_type == none', async () => {
    const sync = await checkLedgerState(fakeTransport(['g', 'a']), localChain());
    assert.strictEqual(sync.in_sync, true);
    assert.strictEqual(sync.fork_type, 'none');

    const stale = await checkLedgerState(fakeTransport(['g', 'x']), localChain());
    assert.strictEqual(stale.in_sync, false);
  });

  await t.test('B7: local_count/remote_count reflect lengths', async () => {
    const r = await checkLedgerState(fakeTransport(['g', 'a', 'b']), localChain());
    assert.strictEqual(r.local_count, 2);
    assert.strictEqual(r.remote_count, 3);
  });

  await t.test('B8: remote missing ⇒ in_sync=false', async () => {
    const r = await checkLedgerState(fakeTransport(['g'], { missing: true }), localChain());
    assert.strictEqual(r.remote_exists, false);
    assert.strictEqual(r.in_sync, false);
  });
});

test('C: checkLedgerState divergence detection', async (t) => {
  await t.test('C1: same-length divergence → divergent', async () => {
    const r = await checkLedgerState(fakeTransport(['g', 'x']), [{ type: 'genesis', block_hash: 'g' }, { type: 'day', day_hash: 'y' }]);
    assert.strictEqual(r.fork_type, 'divergent');
    assert.strictEqual(r.fork_index, 1);
    assert.strictEqual(r.in_sync, false);
  });

  await t.test('C2: remote newer → linear_remote', async () => {
    const r = await checkLedgerState(fakeTransport(['g', 'a', 'b']), localChain());
    assert.strictEqual(r.fork_type, 'linear_remote');
  });

  await t.test('C3: local newer → linear_local', async () => {
    const r = await checkLedgerState(fakeTransport(['g']), localChain());
    assert.strictEqual(r.fork_type, 'linear_local');
  });

  await t.test('C4: genesis mismatch → genesis_mismatch', async () => {
    const r = await checkLedgerState(fakeTransport(['x']), localChain());
    assert.strictEqual(r.fork_type, 'genesis_mismatch');
  });

  await t.test('C5: identical → none, in_sync=true', async () => {
    const r = await checkLedgerState(fakeTransport(['g', 'a']), localChain());
    assert.strictEqual(r.fork_type, 'none');
    assert.strictEqual(r.in_sync, true);
  });
});

test('D: checkLedgerState side-effect-free / warn-and-defer', async (t) => {
  await t.test('D1: only pulls hash_index paths', async () => {
    const tr = fakeTransport(['g']);
    await checkLedgerState(tr, localChain());
    assert.deepStrictEqual([...new Set(tr.pulled)].sort(), [HASH_INDEX_JSON, HASH_INDEX_SHA256].sort());
  });

  await t.test('D2: divergence does not mutate local chain', async () => {
    const chain = localChain();
    const r = await checkLedgerState(fakeTransport(['g', 'x']), chain);
    assert.strictEqual(r.fork_type, 'divergent');
    assert.strictEqual(chain.length, 2);
    assert.strictEqual(chain[0].block_hash, 'g');
    assert.strictEqual(chain[1].day_hash, 'a');
  });

  await t.test('D3: result carries fork_type for the caller to warn', async () => {
    const r = await checkLedgerState(fakeTransport(['g', 'x']), [{ type: 'genesis', block_hash: 'g' }, { type: 'day', day_hash: 'y' }]);
    assert.strictEqual(r.fork_type, 'divergent');
  });

  await t.test('D4: idempotent — two calls equal', async () => {
    const tr = fakeTransport(['g', 'a']);
    const r1 = await checkLedgerState(tr, localChain());
    const r2 = await checkLedgerState(tr, localChain());
    assert.deepStrictEqual(r1, r2);
  });
});
