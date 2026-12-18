# SR-07 — Worker Fails Open → Fail Closed (Test Exploration, Phase 1)

> **Plan:** `docs/design/flaws/SR-07_WORKER_FAIL_OPEN.md`
> **Purpose:** Blueprint of every test assertion needed to make the staging Worker fail
> **closed** when `PHPOC_API_KEY` is unset/empty, instead of silently skipping auth.
> **Status:** ✅ Phase 4 (REFACTOR) — all 30 assertions GREEN (hermetic)
> **Next Phase:** None — SR-07 complete

---

## Architecture Overview

The Cloudflare staging Worker (`worker/src/index.ts`) gates all storage traffic behind an
`X-Api-Key` header check, but today the check is *conditional*:

```ts
const apiKey = env.PHPOC_API_KEY;
if (apiKey) {                                   // ← fail-OPEN: skips when unset
  const provided = request.headers.get('X-Api-Key');
  if (!provided || provided !== apiKey) return withCors(403);
}
```

When `PHPOC_API_KEY` is `undefined`/empty, the guard is skipped entirely and every route —
generic blobs (`GET`/`PUT`/`DELETE`, `?prefix=` list), the row-level staging endpoints
(manifest + per-row CRUD), and the device-cookie CAS path — is world-accessible. `wrangler.toml`
only *names* the secret (`[vars] API_KEY_ENV = "PHPOC_API_KEY"`); it does not guarantee the
secret is populated, so a fresh/misconfigured deploy silently disables auth.

**Fix shape:** extract the auth decision into a pure module and invert the guard.

```
worker/src/auth.ts (NEW, pure — no I/O):
  AUTH_HEADER            = 'X-Api-Key'
  isApiKeyConfigured(env) : boolean        // non-empty (trimmed) string?
  authorize(request, env) : Response | null // null = proceed; else reject Response

worker/src/index.ts (router restructure):
  1. OPTIONS                      → 204 (preflight — never auth-gated)
  2. GET /health                  → handleHealth(env) (200 configured / 503 unconfigured)
  3. authorize(request, env)      → if non-null, wrap CORS + return it   ← FAIL CLOSED
  4. route switch (unchanged)
```

All of SR-07 is **hermetic** — the fail-open behavior cannot be observed against the live test
Worker (it is always deployed with a key). Tests invoke `worker.fetch()` directly with a mock
`R2Bucket`, or import the pure `auth.ts` functions directly.

---

## Key decisions (locked in Phase 1, confirmable in Phase 3)

1. **Fail-closed status = `503 Service Unavailable`** (body `"Service Unavailable: API key not
   configured"`). Rationale: an unset key is a *server misconfiguration*, not a client-credential
   problem — `503` signals "not ready to serve", distinct from `403` ("you gave the wrong key").
   The flaw doc permits `503`/`401`; `503` is chosen to keep `403` semantically reserved for
   bad-credential rejection (existing live tests assert `403` for wrong/missing header).
2. **Wrong/missing header = `403 Forbidden`** (body `"Unauthorized"`) — unchanged from today.
3. **`/health` is exempt from auth** (so a deploy probe can distinguish "not deployed" from
   "deployed but misconfigured") and becomes the *health assertion* the flaw requires: it returns
   `200` `{ok:true, service:"phpoc-staging", authConfigured:true}` when the key is configured, and
   `503` `{ok:false, service:"phpoc-staging", authConfigured:false}` when it is not.
4. **`OPTIONS` preflight stays auth-exempt** (`204`), matching today's behavior.
5. **Config-read path unchanged:** the Worker keeps reading `env.PHPOC_API_KEY` directly (the
   secret is bound there via `wrangler secret put PHPOC_API_KEY`). The vestigial `[vars]
   API_KEY_ENV` entry stays as documentation-only; wrangler comments + `worker/AGENTS.md` are
   updated to state the secret is **required** (Worker is unusable without it).
6. **Empty string and whitespace-only keys are treated as unconfigured** (trim in
   `isApiKeyConfigured`), so a secret accidentally set to `""` still fails closed.

---

## Test Groups

### Group A — `isApiKeyConfigured` (pure) — 4 assertions
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| A1 | `isApiKeyConfigured({})` (key `undefined`) → `false` | Missing secret detected | The exact fail-open trigger — no secret in env |
| A2 | `isApiKeyConfigured({PHPOC_API_KEY: ''})` → `false` | Empty secret detected | `''` is a common "set but blank" deploy mistake; must fail closed too |
| A3 | `isApiKeyConfigured({PHPOC_API_KEY: '   '})` → `false` | Whitespace-only detected | Decision 6 — trimmed check, no "configured but unusable" gap |
| A4 | `isApiKeyConfigured({PHPOC_API_KEY: 'real-key'})` → `true` | Real secret passes | Positive control — the gate still opens when configured |

### Group B — `authorize` (pure) — 5 assertions
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| B1 | `authorize(req, {})` → non-null `Response` with `status 503` | Fail closed (no key) | The inversion: unset key *rejects*, never skips |
| B2 | `authorize(req, {PHPOC_API_KEY: ''})` → `503` | Fail closed (empty key) | Empty string is not "configured" (decision 2) |
| B3 | `authorize(req, {PHPOC_API_KEY: 'k'})` with no header → `403` | Missing credential rejected | Only *after* config is confirmed do we check the header |
| B4 | `authorize(req, {PHPOC_API_KEY: 'k'})` with wrong header → `403` | Bad credential rejected | Preserves existing live-test contract (`403`) |
| B5 | `authorize(req, {PHPOC_API_KEY: 'k'})` with matching header → `null` | Correct credential passes | `null` signals "proceed to routing" |

### Group C — Router fail-closed (hermetic, mock `R2Bucket`) — 11 assertions
Every assertion runs `worker.fetch()` with `PHPOC_API_KEY` unset/empty; the mock bucket records
call counts so we can prove the guard fires **before** any storage I/O.

| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| C1 | `GET /staging/blobs/x.bin` (no key) → `503` | Blob read fails closed | Read routes were world-readable before |
| C2 | `PUT /staging/blobs/x.bin` (no key) → `503` | Blob write fails closed | Write routes were world-writable before |
| C3 | `DELETE /staging/blobs/x.bin` (no key) → `503` | Blob delete fails closed | Delete routes were world-accessible before |
| C4 | `GET /?prefix=x` (no key) → `503` | List fails closed | The flaw names `list` explicitly |
| C5 | `GET /…/storage/staging/manifest` (no key) → `503` | Manifest read fails closed | Row-level staging read route |
| C6 | `GET /…/storage/staging/rows/{id}` (no key) → `503` | Row read fails closed | Row-level staging read route |
| C7 | `PUT /…/storage/staging/rows/{id}` (no key) → `503` | Row write fails closed | Row-level staging write route |
| C8 | `DELETE /…/storage/staging/rows/{id}` (no key) → `503` | Row delete fails closed | Row-level staging delete route |
| C9 | `POST /staging/blobs/x.bin` (no key) → `503` | Auth precedes method gate | Fail closed even for disallowed methods — auth first |
| C10 | `OPTIONS /…` (no key) → `204` | Preflight stays exempt | CORS preflight must never require auth (decision 4) |
| C11 | `get`/`put`/`delete`/`list` call counts are all `0` after C1–C9 | Guard fires before R2 | Proves the 503 is the auth gate, not a downstream error |

### Group D — Health endpoint (hermetic, mock `R2Bucket`) — 5 assertions
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| D1 | `GET /health` with key set → `200`, body `{ok:true, authConfigured:true}` | Healthy-when-configured | The "startup/health assertion" the flaw requires, positive arm |
| D2 | `GET /health` with key unset → `503`, body `{ok:false, authConfigured:false}` | Unhealthy-when-unset | The health assertion's negative arm — misconfig is observable |
| D3 | `GET /health` with empty key → `503` | Empty counts as unset | Mirrors A2/B2 at the health surface |
| D4 | `GET /health` with key set but **no** `X-Api-Key` header → `200` | Health exempt from auth | Probes carry no key; health must stay reachable (decision 3) |
| D5 | `GET /health` response carries CORS headers | CORS on health | `withCors` is applied uniformly; browser probes unaffected |

### Group E — Router regression (key set, mock `R2Bucket`) — 5 assertions
Guards against the fail-closed change breaking the *normal* auth path when a key **is** set.

| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| E1 | `GET /staging/blobs/x.bin` with correct key → `404` (empty mock) | Auth passes, routes run | `404` (not `403`/`503`) proves the gate opened |
| E2 | `GET /staging/blobs/x.bin` with wrong key → `403` | Bad key still rejected | Existing live `A2` contract preserved |
| E3 | `GET /staging/blobs/x.bin` with no header (key set) → `403` | Missing header still rejected | Existing live `A1` contract preserved |
| E4 | `PUT /staging/blobs/x.bin` with correct key → `200` and mock `put` called | Write still works | `200` proves routing reached `handlePut` |
| E5 | `GET /?prefix=x` with correct key → `200` + JSON array | List still works | Regression on the `?prefix` list path |

---

## Implementation map (Phase 3 preview)

| File | Change |
|------|--------|
| `worker/src/auth.ts` | **NEW** — `AUTH_HEADER`, `isApiKeyConfigured(env)`, `authorize(request, env)` (pure, no I/O) |
| `worker/src/index.ts` | Import `authorize`/`isApiKeyConfigured`; insert health route before auth; replace the `if (apiKey)` guard with `const r = authorize(request, env); if (r) return withCors(r)`; add `handleHealth(env)` |
| `worker/wrangler.toml` | Comment: `PHPOC_API_KEY` secret is **required** (fail-closed when unset) |
| `worker/wrangler.testing.toml` | Same comment update |
| `worker/AGENTS.md` | Update "Auth:" local contract from "required **if** set" → "required; fail-closed" |

## Test file map (Phase 2 preview)

- `worker/test/sr07_auth_fail_closed.test.ts` — Groups A + B (pure `auth.ts`, guarded dynamic import so RED fails on `toBeTypeOf('function')`, not module-not-found)
- `worker/test/sr07_auth_router_fail_closed.test.ts` — Groups C + D + E (import `src/index.ts` default, mock `R2Bucket`, hermetic)

## Verification

- `cd worker && npx vitest run test/sr07_auth_fail_closed.test.ts test/sr07_auth_router_fail_closed.test.ts` (hermetic)
- `cd worker && npx vitest run` — full suite (existing live tests need `PHPOC_API_KEY`; they assert the unchanged `403` contract and must stay green)
- Live sanity (optional, post-deploy): `curl -sS https://<worker>/health` → `{"ok":true,…, "authConfigured":true}`
