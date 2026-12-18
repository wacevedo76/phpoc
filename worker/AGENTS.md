# Cloudflare Staging Worker

## Purpose
Cloudflare Worker serving as the remote staging store for PH Ledger. Provides two service tiers:
1. **Generic blob store** — HTTP pass-through to R2 for opaque encrypted blobs (original design)
2. **Row-level staging** (ADR-025) — per-activity CRUD with manifest, push guard, and LWW sync support

No decryption or ledger logic — all security is client-side via encryption.

## Ownership
- `src/index.ts` — Worker entry point: CORS, auth routing, generic blob handlers (+ atomic conditional writes, SR-05)
- `src/auth.ts` — Pure API-key auth gate (SR-07): `isApiKeyConfigured(env)` + `authorize(request, env)` (fail-closed 503/403, no I/O)
- `src/conditional_put.ts` — Pure `buildConditionalPut(headers)` + `stripEtagQuotes(value)` mapping `If-Match`/`If-None-Match` → R2 `onlyIf` (SR-05)
- `src/row_level_staging.ts` — Row-level staging types, validation, manifest helpers, HTTP handlers
- `src/cookie_cas.ts` — Pure `isStaleWrite(incomingSeq, storedSeq)` predicate + `readCookieSeq(body)` extraction helper for the device-cookie stale-write guard (ADR-034 P1)
- `wrangler.toml` / `wrangler.testing.toml` — Cloudflare Worker config (prod/test)
- `package.json` — Node.js project manifest (TypeScript, vitest, wrangler)
- `test/index.test.ts` — 49 blob store integration tests
- `test/row_level_endpoints.test.ts` — 55 row-level staging integration tests
- `test/cookie_cas.test.ts` — 9 hermetic tests: `isStaleWrite` (J1–J5) + `readCookieSeq` extraction (4)
- `test/sr07_auth_fail_closed.test.ts` — 9 hermetic tests (Groups A/B): `isApiKeyConfigured` + `authorize` pure fail-closed decisions (SR-07)
- `test/sr07_auth_router_fail_closed.test.ts` — 21 hermetic router tests (Groups C/D/E): mock-R2 fail-closed `503`, `/health` config assertion, key-set regression (SR-07)
- `test/fake_r2.ts` — stateful in-memory R2 test double with R2 conditional-put semantics (SR-05 helper)
- `test/sr05_conditional_put.test.ts` — 17 hermetic tests (Groups A/B/E): `buildConditionalPut` + `If-Match`/`If-None-Match` → 412 + CORS (SR-05)
- `test/sr05_cookie_row_atomic_cas.test.ts` — 16 hermetic tests (Groups C/D): cookie `seq` + row `updated_at` atomic CAS (SR-05)
- `test/cookie_cas_live.test.ts` — live device-cookie CAS route tests (J6–J10), require deployed Worker + API key

## Local Contracts
- Worker has no knowledge of phpoc encryption, ledger structure, or blob format
- Auth: X-Api-Key header REQUIRED; fails closed (503) when PHPOC_API_KEY unset/empty (SR-07); 403 on wrong/missing header. `/health` is auth-exempt and reports `authConfigured`
- Conditional writes (SR-05): generic blob PUT honors `If-Match`/`If-None-Match` (→ `412` on mismatch); device-cookie `seq` CAS and row `updated_at` guard write atomically via `onlyIf: {etagMatches: existing.etag}` (`409` on a lost race)
- CORS: all responses include permissive CORS headers
- Data stored in R2 (Cloudflare object storage), swap to S3/B2 by changing binding

### Row-Level Staging Endpoints (ADR-025)
- `GET /.../storage/staging/manifest` → `{rows: [...], version: N}`
- `GET /.../storage/staging/rows/{id}` → row JSON or 404
- `PUT /.../storage/staging/rows/{id}` → 200 | 400 (validation) | 409 (stale updated_at)
- `DELETE /.../storage/staging/rows/{id}` → 200 | 404
- Push guard: rejects PUT when `updated_at ≤ existing.updated_at`

### Device-Cookie CAS (ADR-034 P1)
- Only the path `…/staging/blobs/device_cookie.bin` is guarded; all other blob PUTs stay blind pass-through
- Guard: parse the incoming cookie body's `seq`; if present and `≤` the stored object's `seq`, return `409` (`{"error":"Conflict: seq is not newer than existing cookie"}`); a non-stale write is applied with an atomic `onlyIf: {etagMatches}` guard so a concurrent writer can't slip in (SR-05)
- Absent/unparseable incoming `seq` (legacy cookie) → accepted last-write-wins (D9), so old clients are never broken mid-migration
- Pure predicate + seq extraction live in `cookie_cas.ts` (`isStaleWrite(incomingSeq?, storedSeq?)`, `readCookieSeq(body?)`); `index.ts` only calls them

## Work Guidance
- Keep row-level staging logic in `row_level_staging.ts`
- Keep the CAS predicate and seq extraction in `cookie_cas.ts` (pure, no I/O)
- `index.ts` is the thin router — imports handlers, no staging logic inline
- Don't add ledger logic or decryption here

## Verification
- Tests run via `npm test` (vitest) — 104 live integration tests (index + row-level) + 72 hermetic tests (cookie_cas + sr07 auth + sr05 CAS) that need no deploy
- Deploy test Worker before running tests: `npx wrangler deploy -c wrangler.testing.toml`
- Remote Worker test credentials: `TEST_CREDENTIALS.md` at repo root (gitignored) — Worker URL, API key, and verification script

## Child DOX Index
None.
