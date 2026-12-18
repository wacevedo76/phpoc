/**
 * worker/test/sr07_auth_fail_closed.test.ts — SR-07 pure auth-gate tests (Phase 2: RED).
 *
 * Hermetic unit tests for the extracted `worker/src/auth.ts` module:
 *
 *   isApiKeyConfigured(env)  → boolean (non-empty, trimmed string?)
 *   authorize(request, env)  → Response | null (null = proceed; else 503/403 reject)
 *
 * Fail-closed contract (docs/design/flaws/SR-07_WORKER_FAIL_OPEN.md):
 *   key unset/empty/whitespace → 503  (fail CLOSED, never skip auth)
 *   key set + missing/wrong header → 403  (unchanged)
 *   key set + matching header → null  (proceed)
 *
 * Phase 2 (RED): `src/auth.ts` does not exist yet, so `isApiKeyConfigured`/`authorize`
 * resolve to `undefined` and every test fails on the `toBeTypeOf('function')` assertion
 * (not an import error — the dynamic import is guarded).
 *
 * Blueprint: docs/planning/SR07_WORKER_FAIL_CLOSED_PHASE1.md (Groups A + B)
 *
 * Run: cd worker && npx vitest run test/sr07_auth_fail_closed.test.ts
 */

import { describe, it, expect, beforeAll } from 'vitest';

type IsApiKeyConfigured = (env: { PHPOC_API_KEY?: string }) => boolean;
type Authorize = (request: Request, env: { PHPOC_API_KEY?: string }) => Response | null;

let isApiKeyConfigured: IsApiKeyConfigured | undefined;
let authorize: Authorize | undefined;

beforeAll(async () => {
  try {
    const mod = await import('../src/auth');
    isApiKeyConfigured = (mod as { isApiKeyConfigured?: IsApiKeyConfigured }).isApiKeyConfigured;
    authorize = (mod as { authorize?: Authorize }).authorize;
  } catch {
    // Module not created yet (RED phase) — helpers stay undefined.
    isApiKeyConfigured = undefined;
    authorize = undefined;
  }
});

function makeReq(apiKey?: string): Request {
  const headers: Record<string, string> = {};
  if (apiKey !== undefined) headers['X-Api-Key'] = apiKey;
  return new Request('https://worker.test/staging/blobs/x.bin', { method: 'GET', headers });
}

describe('Group A: isApiKeyConfigured — pure config detection (A1–A4)', () => {
  it('A1: undefined key → false (missing secret detected)', () => {
    expect(isApiKeyConfigured).toBeTypeOf('function');
    expect(isApiKeyConfigured!({})).toBe(false);
  });

  it('A2: empty-string key → false', () => {
    expect(isApiKeyConfigured).toBeTypeOf('function');
    expect(isApiKeyConfigured!({ PHPOC_API_KEY: '' })).toBe(false);
  });

  it('A3: whitespace-only key → false (trimmed)', () => {
    expect(isApiKeyConfigured).toBeTypeOf('function');
    expect(isApiKeyConfigured!({ PHPOC_API_KEY: '   ' })).toBe(false);
  });

  it('A4: real key → true (positive control)', () => {
    expect(isApiKeyConfigured).toBeTypeOf('function');
    expect(isApiKeyConfigured!({ PHPOC_API_KEY: 'real-key' })).toBe(true);
  });
});

describe('Group B: authorize — fail-closed / fail-auth decision (B1–B5)', () => {
  it('B1: unset key → 503 (fail closed, never skip)', () => {
    expect(authorize).toBeTypeOf('function');
    const r = authorize!(makeReq(), {});
    expect(r).not.toBeNull();
    expect(r!.status).toBe(503);
  });

  it('B2: empty-string key → 503', () => {
    expect(authorize).toBeTypeOf('function');
    const r = authorize!(makeReq(), { PHPOC_API_KEY: '' });
    expect(r).not.toBeNull();
    expect(r!.status).toBe(503);
  });

  it('B3: key set + missing header → 403', () => {
    expect(authorize).toBeTypeOf('function');
    const r = authorize!(makeReq(), { PHPOC_API_KEY: 'k' });
    expect(r).not.toBeNull();
    expect(r!.status).toBe(403);
  });

  it('B4: key set + wrong header → 403', () => {
    expect(authorize).toBeTypeOf('function');
    const r = authorize!(makeReq('wrong'), { PHPOC_API_KEY: 'k' });
    expect(r).not.toBeNull();
    expect(r!.status).toBe(403);
  });

  it('B5: key set + matching header → null (proceed)', () => {
    expect(authorize).toBeTypeOf('function');
    expect(authorize!(makeReq('k'), { PHPOC_API_KEY: 'k' })).toBeNull();
  });
});
