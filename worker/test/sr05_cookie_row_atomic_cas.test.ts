/**
 * worker/test/sr05_cookie_row_atomic_cas.test.ts — SR-05 cookie/row atomic CAS (Phase 2: RED).
 *
 * Hermetic tests for the SR-05 atomic-CAS fix on the two read-check-then-write
 * paths that are currently non-atomic:
 *
 *   Group C — device-cookie seq CAS is made atomic (onlyIf.etagMatches on the not-stale put)
 *   Group D — row-level updated_at guard is made atomic (same pattern)
 *
 * Phase 2 (RED): the Worker still does a bare read-then-unconditional-write, so
 * the atomicity-wiring assertions (C5/D4) fail because put() is called with no
 * onlyIf; the race-lost assertions (C6/D5) fail because put()'s null return is
 * ignored (200 instead of 409). C1–C4/C7/C8 + D1–D3/D6/D7 are regression guards
 * that stay green.
 *
 * Blueprint: docs/planning/SR05_STAGING_ATOMIC_CAS_PHASE1.md (Groups C, D)
 *
 * Run: cd worker && npx vitest run test/sr05_cookie_row_atomic_cas.test.ts
 */

import { describe, it, expect } from 'vitest';
import worker, { type Env } from '../src/index';
import { FakeR2Bucket } from './fake_r2';

const API_KEY = 'test-key';

const COOKIE_PATH = '/staging/blobs/device_cookie.bin';
const COOKIE_KEY = 'staging/blobs/device_cookie.bin';

const ROW_ID = 'abc1234567';
const ROW_PATH = `/u/123/storage/staging/rows/${ROW_ID}`;
const ROW_KEY = `u/123/storage/staging/rows/${ROW_ID}`;
const MANIFEST_KEY = 'u/123/storage/staging/manifest';

// ── Helpers ────────────────────────────────────────────────────────────────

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

function cookieBody(seq?: number): string {
  return JSON.stringify({
    device_uuid: 'test-device-cas',
    device_specifier: 'a'.repeat(32),
    ...(seq === undefined ? {} : { seq }),
  });
}

function rowBody(activityId: string, updatedAt: number, activity = 'blob'): string {
  return JSON.stringify({
    activity_id: activityId,
    activity_status: 'staged',
    activity,
    updated_at: updatedAt,
  });
}

function rowPut(body: string): Request {
  return req('PUT', ROW_PATH, { 'Content-Type': 'application/json' }, body);
}

function rowGet(): Request {
  return req('GET', ROW_PATH);
}

// ═══════════════════════════════════════════════════════════════════════════
// Group C: device-cookie CAS atomicity (C1–C8)
// ═══════════════════════════════════════════════════════════════════════════

describe('Group C: device-cookie CAS atomicity (C1–C8)', () => {
  it('C1: cookie PUT seq=5 then seq=6 → both 200', async () => {
    const { env } = makeEnv();
    const r1 = await worker.fetch(req('PUT', COOKIE_PATH, {}, cookieBody(5)), env);
    expect(r1.status).toBe(200);
    const r2 = await worker.fetch(req('PUT', COOKIE_PATH, {}, cookieBody(6)), env);
    expect(r2.status).toBe(200);
  });

  it('C2: cookie PUT seq=5 then seq=5 → 409', async () => {
    const { env } = makeEnv();
    await worker.fetch(req('PUT', COOKIE_PATH, {}, cookieBody(5)), env);
    const res = await worker.fetch(req('PUT', COOKIE_PATH, {}, cookieBody(5)), env);
    expect(res.status).toBe(409);
  });

  it('C3: cookie PUT seq=5 then seq=4 → 409', async () => {
    const { env } = makeEnv();
    await worker.fetch(req('PUT', COOKIE_PATH, {}, cookieBody(5)), env);
    const res = await worker.fetch(req('PUT', COOKIE_PATH, {}, cookieBody(4)), env);
    expect(res.status).toBe(409);
  });

  it('C4: cookie PUT with no seq → 200 (last-write-wins)', async () => {
    const { env } = makeEnv();
    await worker.fetch(req('PUT', COOKIE_PATH, {}, cookieBody(5)), env);
    const res = await worker.fetch(req('PUT', COOKIE_PATH, {}, cookieBody(undefined)), env);
    expect(res.status).toBe(200);
  });

  it('C5: non-stale cookie PUT carries onlyIf etagMatches (atomicity wiring)', async () => {
    const { env, fake } = makeEnv();
    await worker.fetch(req('PUT', COOKIE_PATH, {}, cookieBody(5)), env);
    const etagBefore = fake.lastEtag(COOKIE_KEY)!;
    await worker.fetch(req('PUT', COOKIE_PATH, {}, cookieBody(6)), env);

    const cookiePuts = fake.putsTo(COOKIE_KEY);
    expect(cookiePuts[1].options?.onlyIf?.etagMatches).toBe(etagBefore);
  });

  it('C6: cookie PUT where put returns null (race lost) → 409', async () => {
    const { env, fake } = makeEnv();
    await worker.fetch(req('PUT', COOKIE_PATH, {}, cookieBody(5)), env);
    fake.failNextPut = true;
    const res = await worker.fetch(req('PUT', COOKIE_PATH, {}, cookieBody(6)), env);
    expect(res.status).toBe(409);
  });

  it('C7: non-cookie blob PUT → no cookie-CAS onlyIf', async () => {
    const { env, fake } = makeEnv();
    const res = await worker.fetch(req('PUT', '/staging/blobs/other.bin', {}, 'data'), env);
    expect(res.status).toBe(200);
    expect(fake.putsTo('staging/blobs/other.bin')[0].options).toBeUndefined();
  });

  it('C8: first cookie write (no existing) → 200, unconditional', async () => {
    const { env, fake } = makeEnv();
    const res = await worker.fetch(req('PUT', COOKIE_PATH, {}, cookieBody(5)), env);
    expect(res.status).toBe(200);
    expect(fake.putsTo(COOKIE_KEY)[0].options).toBeUndefined();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Group D: row-level updated_at atomicity (D1–D8)
// ═══════════════════════════════════════════════════════════════════════════

describe('Group D: row-level updated_at atomicity (D1–D8)', () => {
  it('D1: row PUT updated_at=100 then 200 → both 200', async () => {
    const { env } = makeEnv();
    const r1 = await worker.fetch(rowPut(rowBody(ROW_ID, 100)), env);
    expect(r1.status).toBe(200);
    const r2 = await worker.fetch(rowPut(rowBody(ROW_ID, 200)), env);
    expect(r2.status).toBe(200);
  });

  it('D2: row PUT updated_at=100 then 100 → 409', async () => {
    const { env } = makeEnv();
    await worker.fetch(rowPut(rowBody(ROW_ID, 100)), env);
    const res = await worker.fetch(rowPut(rowBody(ROW_ID, 100)), env);
    expect(res.status).toBe(409);
  });

  it('D3: row PUT updated_at=200 then 100 → 409', async () => {
    const { env } = makeEnv();
    await worker.fetch(rowPut(rowBody(ROW_ID, 200)), env);
    const res = await worker.fetch(rowPut(rowBody(ROW_ID, 100)), env);
    expect(res.status).toBe(409);
  });

  it('D4: newer row PUT carries onlyIf etagMatches (atomicity wiring)', async () => {
    const { env, fake } = makeEnv();
    await worker.fetch(rowPut(rowBody(ROW_ID, 100)), env);
    const etagBefore = fake.lastEtag(ROW_KEY)!;
    await worker.fetch(rowPut(rowBody(ROW_ID, 200)), env);

    const rowPuts = fake.putsTo(ROW_KEY);
    expect(rowPuts[1].options?.onlyIf?.etagMatches).toBe(etagBefore);
  });

  it('D5: row PUT where put returns null (race lost) → 409, manifest NOT updated', async () => {
    const { env, fake } = makeEnv();
    await worker.fetch(rowPut(rowBody(ROW_ID, 100)), env);
    const manifestPutsBefore = fake.putsTo(MANIFEST_KEY).length;
    fake.failNextPut = true;
    const res = await worker.fetch(rowPut(rowBody(ROW_ID, 200)), env);
    expect(res.status).toBe(409);
    expect(fake.putsTo(MANIFEST_KEY).length).toBe(manifestPutsBefore);
  });

  it('D6: first row write (no existing) → 200, unconditional', async () => {
    const { env, fake } = makeEnv();
    const res = await worker.fetch(rowPut(rowBody(ROW_ID, 100)), env);
    expect(res.status).toBe(200);
    expect(fake.putsTo(ROW_KEY)[0].options).toBeUndefined();
  });

  it('D7: 409 response carries CORS headers', async () => {
    const { env } = makeEnv();
    await worker.fetch(rowPut(rowBody(ROW_ID, 100)), env);
    const res = await worker.fetch(rowPut(rowBody(ROW_ID, 100)), env);
    expect(res.status).toBe(409);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
  });

  it('D8: after race-lost 409, row data unchanged', async () => {
    const { env, fake } = makeEnv();
    await worker.fetch(rowPut(rowBody(ROW_ID, 100, 'winner')), env);
    fake.failNextPut = true;
    const res = await worker.fetch(rowPut(rowBody(ROW_ID, 200, 'loser')), env);
    expect(res.status).toBe(409);

    const body = await (await worker.fetch(rowGet(), env)).json() as { activity: string; updated_at: number };
    expect(body.activity).toBe('winner');
    expect(body.updated_at).toBe(100);
  });
});
