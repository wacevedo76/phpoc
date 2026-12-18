/**
 * worker/test/sr05_conditional_put.test.ts — SR-05 conditional-write tests (Phase 2: RED).
 *
 * Hermetic tests for the SR-05 atomic-CAS fix on the generic blob PUT path:
 *
 *   Group A — buildConditionalPut / stripEtagQuotes (pure header→R2Conditional map)
 *   Group B — generic blob handlePut honors If-Match / If-None-Match → 412 on mismatch
 *   Group E — CORS preflight allows If-Match (and keeps If-None-Match)
 *
 * Phase 2 (RED): `src/conditional_put.ts` does not exist yet (Group A fails on
 * the `toBeTypeOf('function')` guard). The generic `handlePut` ignores If-Match/
 * If-None-Match, so B3/B4/B6/B7 fail with status 200 vs expected 412, and E1
 * fails because CORS lacks If-Match. B1/B2/B5/B8 + E2 are regression guards that
 * stay green.
 *
 * Blueprint: docs/planning/SR05_STAGING_ATOMIC_CAS_PHASE1.md (Groups A, B, E)
 *
 * Run: cd worker && npx vitest run test/sr05_conditional_put.test.ts
 */

import { describe, it, expect, beforeAll } from 'vitest';
import worker, { type Env } from '../src/index';
import { FakeR2Bucket } from './fake_r2';

const API_KEY = 'test-key';

// ── Group A: pure helper (guarded dynamic import) ──────────────────────────

type R2Conditional = { etagMatches?: string; etagDoesNotMatch?: string };
type BuildConditionalPut = (headers: Headers) => R2Conditional | undefined;

let buildConditionalPut: BuildConditionalPut | undefined;

beforeAll(async () => {
  try {
    const mod = await import('../src/conditional_put');
    buildConditionalPut = (mod as { buildConditionalPut?: BuildConditionalPut }).buildConditionalPut;
  } catch {
    // Module not created yet (RED phase) — helper stays undefined.
    buildConditionalPut = undefined;
  }
});

// ── Group B/E: hermetic router ─────────────────────────────────────────────

function makeEnv(apiKey = API_KEY): { env: Env; fake: FakeR2Bucket } {
  const fake = new FakeR2Bucket();
  const env: Env = {
    PHPOC_BUCKET: fake as unknown as R2Bucket,
    PHPOC_API_KEY: apiKey,
  };
  return { env, fake };
}

function req(
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string,
): Request {
  return new Request(`https://worker.test${path}`, {
    method,
    headers: { 'X-Api-Key': API_KEY, ...headers },
    body,
  });
}

const BLOB_PATH = '/staging/blobs/x.bin';
const BLOB_KEY = 'staging/blobs/x.bin';

function quote(etag: string): string {
  return `"${etag}"`;
}

// ═══════════════════════════════════════════════════════════════════════════
// Group A: buildConditionalPut — pure header→R2Conditional map (A1–A7)
// ═══════════════════════════════════════════════════════════════════════════

describe('Group A: buildConditionalPut (A1–A7)', () => {
  it('A1: no conditional headers → undefined', () => {
    expect(buildConditionalPut).toBeTypeOf('function');
    expect(buildConditionalPut!(new Headers())).toBeUndefined();
  });

  it('A2: If-Match "etag" → { etagMatches: "etag" } (quotes stripped)', () => {
    expect(buildConditionalPut).toBeTypeOf('function');
    expect(buildConditionalPut!(new Headers({ 'If-Match': '"etag"' }))).toEqual({ etagMatches: 'etag' });
  });

  it('A3: If-Match W/"etag" → { etagMatches: "etag" } (weak prefix + quotes stripped)', () => {
    expect(buildConditionalPut).toBeTypeOf('function');
    expect(buildConditionalPut!(new Headers({ 'If-Match': 'W/"etag"' }))).toEqual({ etagMatches: 'etag' });
  });

  it('A4: If-None-Match "etag" → { etagDoesNotMatch: "etag" }', () => {
    expect(buildConditionalPut).toBeTypeOf('function');
    expect(buildConditionalPut!(new Headers({ 'If-None-Match': '"etag"' }))).toEqual({ etagDoesNotMatch: 'etag' });
  });

  it('A5: If-Match * → undefined (wildcard ignored)', () => {
    expect(buildConditionalPut).toBeTypeOf('function');
    expect(buildConditionalPut!(new Headers({ 'If-Match': '*' }))).toBeUndefined();
  });

  it('A6: If-None-Match * → undefined (wildcard ignored)', () => {
    expect(buildConditionalPut).toBeTypeOf('function');
    expect(buildConditionalPut!(new Headers({ 'If-None-Match': '*' }))).toBeUndefined();
  });

  it('A7: both headers → { etagMatches, etagDoesNotMatch }', () => {
    expect(buildConditionalPut).toBeTypeOf('function');
    expect(
      buildConditionalPut!(new Headers({ 'If-Match': '"a"', 'If-None-Match': '"b"' })),
    ).toEqual({ etagMatches: 'a', etagDoesNotMatch: 'b' });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Group B: generic blob handlePut conditional write (B1–B8)
// ═══════════════════════════════════════════════════════════════════════════

describe('Group B: generic blob handlePut conditional write (B1–B8)', () => {
  it('B1: PUT with no conditional headers → 200 (unconditional write)', async () => {
    const { env, fake } = makeEnv();
    const res = await worker.fetch(req('PUT', BLOB_PATH, {}, 'v1'), env);
    expect(res.status).toBe(200);
    expect(fake.lastEtag(BLOB_KEY)).toBe('etag-1');
  });

  it('B2: PUT then PUT with matching If-Match → 200 (object updated)', async () => {
    const { env, fake } = makeEnv();
    await worker.fetch(req('PUT', BLOB_PATH, {}, 'v1'), env);
    const etag = fake.lastEtag(BLOB_KEY)!;

    const res = await worker.fetch(req('PUT', BLOB_PATH, { 'If-Match': quote(etag) }, 'v2'), env);
    expect(res.status).toBe(200);
    expect(fake.lastEtag(BLOB_KEY)).toBe('etag-2');
  });

  it('B3: PUT with non-matching If-Match → 412, object unchanged', async () => {
    const { env } = makeEnv();
    await worker.fetch(req('PUT', BLOB_PATH, {}, 'v1'), env);

    const res = await worker.fetch(req('PUT', BLOB_PATH, { 'If-Match': '"etag-999"' }, 'v3'), env);
    expect(res.status).toBe(412);

    const getRes = await worker.fetch(req('GET', BLOB_PATH), env);
    expect(await getRes.text()).toBe('v1');
  });

  it('B4: PUT with matching If-None-Match (same etag) → 412', async () => {
    const { env, fake } = makeEnv();
    await worker.fetch(req('PUT', BLOB_PATH, {}, 'v1'), env);
    const etag = fake.lastEtag(BLOB_KEY)!;

    const res = await worker.fetch(req('PUT', BLOB_PATH, { 'If-None-Match': quote(etag) }, 'v2'), env);
    expect(res.status).toBe(412);
  });

  it('B5: PUT with non-matching If-None-Match → 200', async () => {
    const { env } = makeEnv();
    await worker.fetch(req('PUT', BLOB_PATH, {}, 'v1'), env);

    const res = await worker.fetch(req('PUT', BLOB_PATH, { 'If-None-Match': '"etag-999"' }, 'v2'), env);
    expect(res.status).toBe(200);
  });

  it('B6: 412 response carries CORS headers', async () => {
    const { env } = makeEnv();
    await worker.fetch(req('PUT', BLOB_PATH, {}, 'v1'), env);

    const res = await worker.fetch(req('PUT', BLOB_PATH, { 'If-Match': '"etag-999"' }, 'v2'), env);
    expect(res.status).toBe(412);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
  });

  it('B7: 412 response body is non-empty', async () => {
    const { env } = makeEnv();
    await worker.fetch(req('PUT', BLOB_PATH, {}, 'v1'), env);

    const res = await worker.fetch(req('PUT', BLOB_PATH, { 'If-Match': '"etag-999"' }, 'v2'), env);
    expect(res.status).toBe(412);
    expect((await res.text()).length).toBeGreaterThan(0);
  });

  it('B8: If-Match * → 200 (wildcard is a no-op, not a rejection)', async () => {
    const { env } = makeEnv();
    const res = await worker.fetch(req('PUT', BLOB_PATH, { 'If-Match': '*' }, 'v1'), env);
    expect(res.status).toBe(200);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Group E: CORS preflight conditional headers (E1–E2)
// ═══════════════════════════════════════════════════════════════════════════

describe('Group E: CORS preflight conditional headers (E1–E2)', () => {
  it('E1: Access-Control-Allow-Headers includes If-Match', async () => {
    const { env } = makeEnv();
    const res = await worker.fetch(req('OPTIONS', '/anything'), env);
    expect(res.status).toBe(204);
    expect(res.headers.get('Access-Control-Allow-Headers') ?? '').toContain('If-Match');
  });

  it('E2: Access-Control-Allow-Headers includes If-None-Match', async () => {
    const { env } = makeEnv();
    const res = await worker.fetch(req('OPTIONS', '/anything'), env);
    expect(res.status).toBe(204);
    expect(res.headers.get('Access-Control-Allow-Headers') ?? '').toContain('If-None-Match');
  });
});
