/**
 * worker/test/sr07_auth_router_fail_closed.test.ts — SR-07 router-level tests (Phase 2: RED).
 *
 * Hermetic integration tests that drive `worker.fetch()` directly with a mock `R2Bucket`
 * (no network, no live Worker). Proves the fail-closed guard is wired into the router
 * BEFORE any storage I/O:
 *
 *   Group C — key unset/empty → every storage route returns 503, R2 never touched
 *   Group D — /health becomes the auth-config assertion (200 configured / 503 unconfigured)
 *   Group E — key set → normal auth path unchanged (regression guard)
 *
 * Phase 2 (RED): `index.ts` still skips auth when `PHPOC_API_KEY` is unset, so Groups C
 * and D fail with status mismatches (404/200/405 vs expected 503) — assertion errors, not
 * import errors. Group E guards existing behavior and stay green.
 *
 * Blueprint: docs/planning/SR07_WORKER_FAIL_CLOSED_PHASE1.md (Groups C, D, E)
 *
 * Run: cd worker && npx vitest run test/sr07_auth_router_fail_closed.test.ts
 */

import { describe, it, expect, vi } from 'vitest';
import worker, { type Env } from '../src/index';

const BASE = 'https://worker.test';
const MANIFEST_PATH = '/u/123/storage/staging/manifest';
const ROW_PATH = '/u/123/storage/staging/rows/abc1234567';

interface R2Spy {
  get: ReturnType<typeof vi.fn>;
  put: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
  list: ReturnType<typeof vi.fn>;
}

function makeSpy(): R2Spy {
  return {
    get: vi.fn(async (_key: string): Promise<null> => null),
    put: vi.fn(async (_key: string, _body: unknown): Promise<null> => null),
    delete: vi.fn(async (_key: string): Promise<undefined> => undefined),
    list: vi.fn(async (_opts: unknown): Promise<{ objects: unknown[] }> => ({ objects: [] })),
  };
}

function makeEnv(apiKey: string | undefined): { env: Env; spy: R2Spy } {
  const spy = makeSpy();
  const env: Env = {
    PHPOC_BUCKET: spy as unknown as R2Bucket,
    PHPOC_API_KEY: apiKey,
  };
  return { env, spy };
}

function req(method: string, path: string, apiKey?: string, body?: string): Request {
  const headers: Record<string, string> = {};
  if (apiKey !== undefined) headers['X-Api-Key'] = apiKey;
  return new Request(`${BASE}${path}`, { method, headers, body });
}

describe('Group C: router fails closed when PHPOC_API_KEY is unset (C1–C11)', () => {
  it('C1: GET blob → 503', async () => {
    const { env } = makeEnv(undefined);
    const res = await worker.fetch(req('GET', '/staging/blobs/x.bin'), env);
    expect(res.status).toBe(503);
  });

  it('C2: PUT blob → 503', async () => {
    const { env } = makeEnv(undefined);
    const res = await worker.fetch(req('PUT', '/staging/blobs/x.bin', undefined, 'data'), env);
    expect(res.status).toBe(503);
  });

  it('C3: DELETE blob → 503', async () => {
    const { env } = makeEnv(undefined);
    const res = await worker.fetch(req('DELETE', '/staging/blobs/x.bin'), env);
    expect(res.status).toBe(503);
  });

  it('C4: list (?prefix) → 503', async () => {
    const { env } = makeEnv(undefined);
    const res = await worker.fetch(req('GET', '/?prefix=x'), env);
    expect(res.status).toBe(503);
  });

  it('C5: GET manifest → 503', async () => {
    const { env } = makeEnv(undefined);
    const res = await worker.fetch(req('GET', MANIFEST_PATH), env);
    expect(res.status).toBe(503);
  });

  it('C6: GET row → 503', async () => {
    const { env } = makeEnv(undefined);
    const res = await worker.fetch(req('GET', ROW_PATH), env);
    expect(res.status).toBe(503);
  });

  it('C7: PUT row → 503', async () => {
    const { env } = makeEnv(undefined);
    const row = JSON.stringify({
      activity_id: 'abc1234567', activity_status: 'active', activity: '{}', updated_at: 1,
    });
    const res = await worker.fetch(req('PUT', ROW_PATH, undefined, row), env);
    expect(res.status).toBe(503);
  });

  it('C8: DELETE row → 503', async () => {
    const { env } = makeEnv(undefined);
    const res = await worker.fetch(req('DELETE', ROW_PATH), env);
    expect(res.status).toBe(503);
  });

  it('C9: POST (disallowed method) → 503 (auth precedes method gate)', async () => {
    const { env } = makeEnv(undefined);
    const res = await worker.fetch(req('POST', '/staging/blobs/x.bin', undefined, 'data'), env);
    expect(res.status).toBe(503);
  });

  it('C10: OPTIONS preflight → 204 (exempt from auth)', async () => {
    const { env } = makeEnv(undefined);
    const res = await worker.fetch(req('OPTIONS', '/staging/blobs/x.bin'), env);
    expect(res.status).toBe(204);
  });

  it('C11: no R2 I/O for any storage route when key unset', async () => {
    const { env, spy } = makeEnv(undefined);
    const row = JSON.stringify({
      activity_id: 'abc1234567', activity_status: 'active', activity: '{}', updated_at: 1,
    });
    const requests: Request[] = [
      req('GET', '/staging/blobs/a.bin'),
      req('PUT', '/staging/blobs/a.bin', undefined, 'data'),
      req('DELETE', '/staging/blobs/a.bin'),
      req('GET', '/?prefix=x'),
      req('GET', MANIFEST_PATH),
      req('GET', ROW_PATH),
      req('PUT', ROW_PATH, undefined, row),
      req('DELETE', ROW_PATH),
    ];
    for (const r of requests) {
      const res = await worker.fetch(r, env);
      expect(res.status).toBe(503);
    }
    expect(spy.get).not.toHaveBeenCalled();
    expect(spy.put).not.toHaveBeenCalled();
    expect(spy.delete).not.toHaveBeenCalled();
    expect(spy.list).not.toHaveBeenCalled();
  });
});

describe('Group D: health endpoint as the auth-config assertion (D1–D5)', () => {
  it('D1: health with key set → 200 {ok:true, authConfigured:true}', async () => {
    const { env } = makeEnv('real-key');
    const res = await worker.fetch(req('GET', '/health', 'real-key'), env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; authConfigured: boolean };
    expect(body.ok).toBe(true);
    expect(body.authConfigured).toBe(true);
  });

  it('D2: health with key unset → 503 {ok:false, authConfigured:false}', async () => {
    const { env } = makeEnv(undefined);
    const res = await worker.fetch(req('GET', '/health'), env);
    expect(res.status).toBe(503);
    const body = (await res.json()) as { ok: boolean; authConfigured: boolean };
    expect(body.ok).toBe(false);
    expect(body.authConfigured).toBe(false);
  });

  it('D3: health with empty key → 503', async () => {
    const { env } = makeEnv('');
    const res = await worker.fetch(req('GET', '/health'), env);
    expect(res.status).toBe(503);
  });

  it('D4: health with key set but no X-Api-Key header → 200 (exempt)', async () => {
    const { env } = makeEnv('real-key');
    const res = await worker.fetch(req('GET', '/health'), env);
    expect(res.status).toBe(200);
  });

  it('D5: health response carries CORS headers', async () => {
    const { env } = makeEnv('real-key');
    const res = await worker.fetch(req('GET', '/health'), env);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
  });
});

describe('Group E: router regression when PHPOC_API_KEY is set (E1–E5)', () => {
  it('E1: GET blob with correct key → 404 (auth passed, empty mock)', async () => {
    const { env } = makeEnv('k');
    const res = await worker.fetch(req('GET', '/staging/blobs/x.bin', 'k'), env);
    expect(res.status).toBe(404);
  });

  it('E2: GET blob with wrong key → 403', async () => {
    const { env } = makeEnv('k');
    const res = await worker.fetch(req('GET', '/staging/blobs/x.bin', 'wrong'), env);
    expect(res.status).toBe(403);
  });

  it('E3: GET blob with no header (key set) → 403', async () => {
    const { env } = makeEnv('k');
    const res = await worker.fetch(req('GET', '/staging/blobs/x.bin'), env);
    expect(res.status).toBe(403);
  });

  it('E4: PUT blob with correct key → 200 and R2 put called', async () => {
    const { env, spy } = makeEnv('k');
    const res = await worker.fetch(req('PUT', '/staging/blobs/x.bin', 'k', 'data'), env);
    expect(res.status).toBe(200);
    expect(spy.put).toHaveBeenCalledTimes(1);
  });

  it('E5: list with correct key → 200 + JSON array', async () => {
    const { env } = makeEnv('k');
    const res = await worker.fetch(req('GET', '/?prefix=x', 'k'), env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as unknown;
    expect(Array.isArray(body)).toBe(true);
  });
});
