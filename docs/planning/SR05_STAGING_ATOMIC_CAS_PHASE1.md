# SR-05 — Remote Staging Atomic Compare-and-Swap (Test Exploration, Phase 1)

> **Plan:** `docs/design/flaws/SR-05_STAGING_CAS_MISSING.md`
> **Purpose:** Blueprint of every test assertion needed to close the read-check-then-write
> races in the staging Worker and honor HTTP conditional writes, before writing any code.
> **Status:** 🔜 Phase 1 (test exploration)
> **Next Phase:** Phase 2 (RED: test definition)

---

## Architecture Overview

The staging Worker (`worker/src/index.ts`) writes opaque blobs to R2 with a plain
`await env.PHPOC_BUCKET.put(path, body)` — **no conditional write**. Three write paths
carry an implicit "only write if X" intent that is today implemented as a non-atomic
read-check-then-write:

1. **Generic blob PUT** (`handlePut`) — ignores the `If-Match`/`If-None-Match` headers
   that the Flutter transport (`phpoc-flutter/lib/data/sync/transport.dart:87-99`) already
   sends when it holds a cached ETag. A stale client can silently clobber a newer write.
2. **Device-cookie CAS** (`checkCookieCas`, ADR-034 §3a / I8) — `get`s the existing cookie,
   compares `seq`, then a later `put` — two concurrent writers can both pass and both write.
3. **Row-level `updated_at` guard** (`row_level_staging.ts` `handlePutRow`) — `get`s the
   existing row, rejects `row.updated_at <= existing.updated_at`, then a later `put` — same race.

Cloudflare R2 exposes an **atomic** conditional write: `put(key, value, { onlyIf })` where
`onlyIf: R2Conditional = { etagMatches?, etagDoesNotMatch?, uploadedBefore?, uploadedAfter? }`.
On precondition failure `put()` returns **`null`** and the object is **not** stored (strongly
consistent). `etagMatches`/`etagDoesNotMatch` compare against the object's **unquoted** `etag`
(`R2Object.etag`), not the HTTP-quoted `httpEtag`. So:

- Generic `If-Match: "<etag>"` → strip quotes → `onlyIf: { etagMatches: "<unquoted>" }`; null → **412**.
- Cookie CAS → after the `get`, write with `onlyIf: { etagMatches: existing.etag }`; null → **409**.
- Row `updated_at` guard → same pattern; null → **409**.

### Fix shape

```
worker/src/conditional_put.ts (NEW, pure — no I/O):
  stripEtagQuotes(value)      : string | undefined   // "etag"|W/"etag" → etag; '*' → undefined
  buildConditionalPut(headers): R2Conditional | undefined
      // If-Match → etagMatches; If-None-Match → etagDoesNotMatch; both → both; none → undefined

worker/src/index.ts:
  1. CORS_HEADERS 'Access-Control-Allow-Headers' += ', If-Match'
  2. handlePut: condition = buildConditionalPut(request.headers);
                result = put(path, body, condition ? { onlyIf: condition } : undefined);
                if (condition && result === null) → 412
  3. checkCookieCas: not-stale branch does put(path, body, { onlyIf: { etagMatches: existing.etag } });
                null → 409 (race lost); success → 200 (handled atomically)

worker/src/row_level_staging.ts:
  4. handlePutRow: newer-updated_at branch does put(..., { onlyIf: { etagMatches: existing.etag } });
                null → 409 (race lost) BEFORE touching the manifest
```

All of SR-05 is **hermetic** — tests drive `worker.fetch()` directly against a stateful
`FakeR2Bucket` (implements R2's conditional-put semantics + a `failNextPut` hook to force a
precondition failure), or import the pure `conditional_put.ts` helpers directly.

---

## Key decisions (locked in Phase 1, confirmable in Phase 3)

1. **Status codes:** generic conditional-write mismatch → **`412 Precondition Failed`** (RFC 9110);
   cookie `seq` stale and row `updated_at` stale → **`409 Conflict`** (existing contract, unchanged);
   **race-lost** (a non-stale write whose `onlyIf` etag no longer matches) → **`409 Conflict`**
   (the client must re-pull and retry — semantically a conflict, not a client precondition error).
2. **`etagMatches` uses the unquoted `etag`** (`R2Object.etag`), per R2 semantics. The generic
   path strips quotes from the `If-Match`/`If-None-Match` header (which carries the HTTP-quoted
   `httpEtag` the client cached from a GET `ETag` header).
3. **Wildcards out of scope:** `If-Match: *` and `If-None-Match: *` are **ignored** (treated as
   "no condition"). R2 has no direct `etagMatches`-equivalent for the `*` semantics, and no
   current client sends them on PUT. Documented, not implemented.
4. **Cookie path precedence:** for a cookie PUT carrying both a `seq` and an `If-Match` header,
   the domain `seq`-CAS wins (the cookie is a single-owner singleton with its own arbitration);
   `If-Match` still applies to the legacy/no-`seq` fall-through write.
5. **Manifest write stays non-atomic** (documented limitation): the row manifest is derived data
   (rebuildable from rows) and the row itself is now atomically guarded; manifest read-modify-write
   races are out of SR-05 scope.
6. **Unconditional puts never map null→error:** only a `put` issued *with* an `onlyIf` condition
   can return null; the null→412/409 mapping is gated on `condition !== undefined` so existing
   lazy mocks (e.g. the SR-07 auth spy returning null) and blind pass-through PUTs are unaffected.

---

## Test Groups

### Group A — `buildConditionalPut` / `stripEtagQuotes` (pure) — 7 assertions
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| A1 | no `If-Match`/`If-None-Match` header → `undefined` | Unconditional write preserved | Existing clients push with no conditional header; must stay blind |
| A2 | `If-Match: "etag"` → `{ etagMatches: "etag" }` | Quotes stripped | R2 `etagMatches` wants the unquoted `etag`, not the HTTP-quoted `httpEtag` |
| A3 | `If-Match: W/"etag"` → `{ etagMatches: "etag" }` | Weak-prefix + quotes stripped | Lenient parse of valid RFC 9110 entity-tags |
| A4 | `If-None-Match: "etag"` → `{ etagDoesNotMatch: "etag" }` | `If-None-Match` mapped | Prevents overwriting a known version |
| A5 | `If-Match: *` → `undefined` | Wildcard ignored (decision 3) | No R2 `etagMatches` equivalent; must not fabricate a condition |
| A6 | `If-None-Match: *` → `undefined` | Wildcard ignored (decision 3) | Same rationale |
| A7 | both headers → `{ etagMatches, etagDoesNotMatch }` | Both conditions passed | R2 ANDs the conditions; both must ride the single `onlyIf` |

### Group B — generic blob `handlePut` conditional write — 8 assertions
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| B1 | PUT with no conditional headers → 200, object stored | Unconditional write still works | Regression guard — the common path |
| B2 | PUT then PUT with matching `If-Match` → 200, object updated | Matching precondition commits | The happy path for the Flutter transport's cached-ETag push |
| B3 | PUT with non-matching `If-Match` → 412, object **unchanged** | Precondition failure is honored | The core SR-05 fix — stale writer can no longer clobber |
| B4 | PUT with matching `If-None-Match` (same etag) → 412 | `If-None-Match` prevents same-version overwrite | Secondary conditional header honored |
| B5 | PUT with non-matching `If-None-Match` → 200 | `If-None-Match` lets a new version through | Completes the `etagDoesNotMatch` mapping |
| B6 | 412 response carries CORS headers | Browser preflight/error readable | `withCors` applied uniformly (SR-07 pattern) |
| B7 | 412 body is non-empty | Error is diagnosable | Mirrors the 409 body convention |
| B8 | `If-Match: *` → 200 (unconditional) | Wildcard is a no-op, not a rejection | Decision 3 — must not turn `*` into a 412 |

### Group C — device-cookie CAS atomicity — 8 assertions
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| C1 | cookie PUT seq=5 then seq=6 → both 200 | Monotonic progression accepted | ADR-034 §3a normal flow (mirrors live J6) |
| C2 | cookie PUT seq=5 then seq=5 → 409 | Equal `seq` is stale | Existing CAS contract (mirrors live J7) |
| C3 | cookie PUT seq=5 then seq=4 → 409 | Lower `seq` is stale | Existing CAS contract (mirrors live J7) |
| C4 | cookie PUT with no `seq` → 200 (last-write-wins) | Legacy client tolerated (D9) | Must not break old clients mid-migration (mirrors live J8) |
| C5 | non-stale cookie PUT calls `put` with `onlyIf: { etagMatches: <etag from get> }` | **Atomicity wiring** | Proves the write is conditioned on the exact object read — the window is closed |
| C6 | cookie PUT where `put` returns null (race lost) → 409 | Null→409 mapping | A concurrent writer slipped in between read and write; client must retry |
| C7 | non-cookie blob PUT → no `onlyIf` from cookie logic | CAS is cookie-only | The Worker stays blind to other blobs (SR-07 J9 contract) |
| C8 | first cookie write (no existing object) → 200, unconditional | Fresh claim accepted | Nothing to beat — must not fabricate a condition |

### Group D — row-level `updated_at` atomicity — 8 assertions
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| D1 | row PUT then PUT with newer `updated_at` → 200 | Monotonic update accepted | Existing P2 contract |
| D2 | row PUT then PUT with same `updated_at` → 409 | Equal `updated_at` rejected | Existing P3 contract |
| D3 | row PUT then PUT with older `updated_at` → 409 | Older `updated_at` rejected | Existing P4 contract |
| D4 | newer-`updated_at` row PUT calls `put` with `onlyIf: { etagMatches: <etag from get> }` | **Atomicity wiring** | Proves the row write is conditioned on the read object — window closed |
| D5 | row PUT where `put` returns null (race lost) → 409 **and manifest NOT updated** | Null→409 + no side effects | A lost race must not clobber the row NOR bump the manifest |
| D6 | first row write (no existing row) → 200, unconditional | Fresh row accepted | Nothing to guard — no fabricated condition |
| D7 | 409 response carries CORS headers | Browser error readable | Mirrors existing P5/A5 contract |
| D8 | after race-lost 409, row data unchanged | No clobber on lost race | Proves the rejected write did not overwrite the winner |

### Group E — CORS preflight conditional headers — 2 assertions
| ID | Assertion | Purpose | Rationale |
|----|-----------|---------|-----------|
| E1 | OPTIONS response `Access-Control-Allow-Headers` includes `If-Match` | Conditional PUT passes browser preflight | Without it a conditional write 412s at preflight, not at R2 |
| E2 | OPTIONS response `Access-Control-Allow-Headers` includes `If-None-Match` | Existing conditional header retained | Regression — must not drop the existing `If-None-Match` allow |

---

## Implementation map (Phase 3 preview)

| File | Change |
|------|--------|
| `worker/src/conditional_put.ts` | **NEW** — pure `stripEtagQuotes(value)` + `buildConditionalPut(headers)` (no I/O) |
| `worker/src/index.ts` | Add `If-Match` to CORS allow-headers; `handlePut` maps `buildConditionalPut` → `onlyIf` + null→412; `checkCookieCas` not-stale branch does atomic `onlyIf` put (null→409) |
| `worker/src/row_level_staging.ts` | `handlePutRow` newer-`updated_at` branch does atomic `onlyIf` put (null→409) before manifest update |

## Test file map (Phase 2 preview)

- `worker/test/fake_r2.ts` — **NEW** shared `FakeR2Bucket`: stateful in-memory R2 with `get`/`put`/`delete`/`list`, R2-conditional-put semantics (`etagMatches`/`etagDoesNotMatch` against unquoted `etag`, null on failure), deterministic incrementing etags, `lastEtag(key)` accessor, and a `failNextPut` hook to force a precondition failure.
- `worker/test/sr05_conditional_put.test.ts` — Groups A (pure, guarded dynamic import) + B (generic `handlePut`) + E (CORS).
- `worker/test/sr05_cookie_row_atomic_cas.test.ts` — Groups C (cookie CAS) + D (row `updated_at`).

## Verification

- `cd worker && npx vitest run test/sr05_conditional_put.test.ts test/sr05_cookie_row_atomic_cas.test.ts` (hermetic)
- `cd worker && npx vitest run` — full suite: existing SR-07 auth (39), cookie_cas pure (9), plus live suites (need `PHPOC_API_KEY`)
- `cd worker && npx tsc --noEmit` — clean on touched source files
