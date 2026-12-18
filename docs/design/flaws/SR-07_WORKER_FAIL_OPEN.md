# SR-07 — Worker Fails Open When the API Key Is Unset

> **Status:** 🟢 FIXED (4-phase TDD, 2026-12-17)
> **Severity:** 🟠 High *(deployment-dependent)*
> **Category:** `deployment` · `fail-open`
> **Confirmed:** 2026-11-16 (source-level review against codebase)
> **Source:** External LLM security/compatibility review, independently confirmed

## Summary

The Worker's API-key authorization check runs only when `PHPOC_API_KEY` is truthy.
If the secret is missing/unset, the check is skipped entirely and all storage
routes (read/write/delete/list) are open. `wrangler.toml` only declares the *name*
of the secret (`API_KEY_ENV`), so the secret is not guaranteed to be populated.

## What breaks

- A misconfigured or newly-deployed Worker silently disables authentication —
  remote staging blobs and device cookies become world-readable/writable.
- Fail-open behavior is the opposite of what a security boundary should do: the
  safe default is to reject all authenticated routes when no key is configured.

## Where documented

- `worker/src/index.ts` — auth check wrapped in `if (apiKey) { … }`; empty/unset
  `PHPOC_API_KEY` → check skipped → storage routes open.
- `worker/wrangler.toml` — `[vars] API_KEY_ENV = "PHPOC_API_KEY"` names the secret
  but does not populate it.

## Required to fix

- Fail closed: if `PHPOC_API_KEY` is unset, reject all authenticated storage
  routes (return `503`/`401`) rather than skipping the check.
- Add a startup/health assertion that the secret is configured, and document the
  required secret in deployment docs.

## Estimated effort

Low — a guard inversion in the Worker auth path plus a config/health check.

## Dependencies

- None. Independent and quick.

## Exploration log

`worker/src/index.ts` confirmed the fail-open guard (`if (apiKey) { … }`) and that
`wrangler.toml` only declared the secret *name* (`[vars] API_KEY_ENV`), not the secret
itself. The live test Worker is always deployed with a key, so the fail-open path could
not be exercised remotely — the fix is verified hermetically by driving `worker.fetch()`
with a mock `R2Bucket` (no network).

## Resolution

Fixed (4-phase TDD, 2026-12-17). Auth extracted to `worker/src/auth.ts`
(`AUTH_HEADER`, `isApiKeyConfigured`, `authorize`) and the router now fails **closed**:

- `PHPOC_API_KEY` unset/empty/whitespace → **503** on every storage route (blob
  GET/PUT/DELETE, `?prefix` list, manifest, row CRUD) — never skips auth.
- Wrong/missing header (key set) → **403** (unchanged).
- `/health` is auth-exempt and doubles as the config assertion: `200
  {ok:true, authConfigured:true}` when configured, `503 {ok:false, authConfigured:false}`
  otherwise.
- Dead `API_KEY_ENV` var removed from `wrangler.toml`/`wrangler.testing.toml` + the
  `Env` interface; wrangler comments now state the `PHPOC_API_KEY` secret is **required**.

Blueprint: `docs/planning/SR07_WORKER_FAIL_CLOSED_PHASE1.md` (30 assertions, groups
A–E). Tests: `worker/test/sr07_auth_fail_closed.test.ts` (pure, 9) +
`worker/test/sr07_auth_router_fail_closed.test.ts` (hermetic router, 21). All 30 GREEN;
full hermetic suite (cookie_cas + SR-07) 39/39; `tsc` clean on all touched files.
