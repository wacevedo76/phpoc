# SR-05 — Remote Staging Writes Lack Atomic Compare-and-Swap

> **Status:** 🟠 OPEN (unresolved)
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

_(to be filled during remediation)_

## Resolution

_(to be filled when resolved)_
