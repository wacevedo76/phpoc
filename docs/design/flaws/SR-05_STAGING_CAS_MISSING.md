# SR-05 — Remote Staging Writes Lack Atomic Compare-and-Swap

> **Status:** 🟢 FIXED (4-phase TDD, 2026-12-17)
> **Severity:** 🟠 High
> **Category:** `consistency` · `atomicity`
> **Confirmed:** 2026-11-16 (source-level review against codebase)
> **Source:** External LLM security/compatibility review, independently confirmed

## Summary

The Worker's generic blob write performs a plain R2 `put` with **no** conditional
write. The `If-Match` header is not honored (and is absent from the CORS allow
list), and the two guards that do exist (device-cookie CAS, row-level `updated_at`
check) are read-check-then-write races, not atomic compare-and-swap.

## What breaks

- Concurrent devices can both pass the staleness check and both write, so the
  "last writer wins" outcome is not actually serialized — a stale device can
  silently clobber a newer remote write.
- The pull→merge→push reconciliation pattern has no optimistic-concurrency
  protection at the storage layer, so two devices reconciling against the same
  blob can lose each other's updates.

## Where documented

- `worker/src/index.ts` — generic `handlePut` does
  `await env.PHPOC_BUCKET.put(path, body)` with no `If-Match` / CAS.
- `worker/src/index.ts` — device-cookie `checkCookieCas` is a `get` then later
  `put` (read-check-then-write, non-atomic).
- `worker/src/row_level_staging.ts` (~line 214) — `handlePutRow` rejects
  `row.updated_at <= existingRow.updated_at` after a separate `get`, then `put`s —
  a non-atomic read-check-then-write race.
- `worker/src/index.ts` — CORS `Access-Control-Allow-Headers` is
  `X-Api-Key, Content-Type, If-None-Match` (no `If-Match`), so even a
  conditional-write design would fail browser preflight.
- `phpoc-flutter/lib/data/sync/transport.dart` — `push()` *can* send `If-Match`
  when an ETag is cached, but the Worker ignores it on generic blob paths.

## Required to fix

- Implement a real conditional write on the Worker: honor `If-Match` (and/or
  `If-None-Match`) and return `412 Precondition Failed` on mismatch, or use an
  R2 object version/etag check within the write path.
- Add `If-Match` to the CORS `Access-Control-Allow-Headers`.
- Make the row-level `updated_at` guard and the device-cookie CAS atomic (e.g.
  compare-and-set semantics) rather than read-check-then-write.

## Estimated effort

Medium — Worker route changes + client transport to send/retry on `412`. Pairs
with the existing ADR-034 `staging_hash` + `seq` work but must close the
read-check-then-write window.

## Dependencies

- Related to ADR-034 (`STAGING_CHANGE_DETECTION_DESIGN.md`) — this finding is the
  atomicity gap that ADR-034's cookie `seq` mechanism only partially covers.

## Exploration log

Confirmed against `worker/src/index.ts` (generic `handlePut` does a plain
`env.PHPOC_BUCKET.put(path, body)` with no `onlyIf`; `checkCookieCas` is a `get`
then later `put`), `worker/src/row_level_staging.ts` (`handlePutRow` rejects
`row.updated_at <= existing.updated_at` after a separate `get`, then `put`s), and
the CORS allow-list (`X-Api-Key, Content-Type, If-None-Match` — no `If-Match`).
Verified the Flutter transport (`phpoc-flutter/lib/data/sync/transport.dart`)
already sends `If-Match` when it holds a cached ETag, so the Worker was silently
ignoring a conditional write the client already expected.

Confirmed the R2 conditional-write primitive (Cloudflare workers-api-reference):
`put(key, value, { onlyIf })` where `onlyIf.etagMatches`/`etagDoesNotMatch` compare
against the object's **unquoted** `etag`; on precondition failure `put()` returns
`null` and the object is not stored (strongly consistent).

## Resolution

Fixed (4-phase TDD, 2026-12-17). The Worker now performs atomic compare-and-swap
writes on all three paths:

- **Generic blob PUT** honors `If-Match`/`If-None-Match` via a new pure module
  `worker/src/conditional_put.ts` (`buildConditionalPut`/`stripEtagQuotes`), mapping
  the headers onto R2's `onlyIf.etagMatches`/`etagDoesNotMatch`. A failed
  precondition (`put()` → `null`) returns **`412 Precondition Failed`**.
- **Device-cookie CAS** (`checkCookieCas`) writes the non-stale cookie atomically
  with `onlyIf: { etagMatches: existing.etag }`; a lost race returns **`409`**.
- **Row-level `updated_at` guard** (`handlePutRow`) writes atomically the same way
  and returns **`409`** on a lost race, *before* touching the manifest.
- **CORS** `Access-Control-Allow-Headers` now includes `If-Match`.

`If-Match: *` / `If-None-Match: *` wildcards are treated as "no condition" (R2 has
no bare-`etagMatches` equivalent); documented limitation, no client sends them on
PUT. The row manifest remains a non-atomic read-modify-write (derived data,
rebuildable from rows) — out of scope.

Blueprint: `docs/planning/SR05_STAGING_ATOMIC_CAS_PHASE1.md` (33 assertions, groups
A–E). Tests: `worker/test/sr05_conditional_put.test.ts` (17) +
`worker/test/sr05_cookie_row_atomic_cas.test.ts` (16) against a stateful
`worker/test/fake_r2.ts` `FakeR2Bucket` that models R2's conditional-put semantics.
All 33 GREEN; full hermetic suite 72/72; `tsc` clean on touched files.
