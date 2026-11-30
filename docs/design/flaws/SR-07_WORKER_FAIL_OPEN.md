# SR-07 — Worker Fails Open When the API Key Is Unset

> **Status:** 🟠 OPEN (unresolved)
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

_(to be filled during remediation)_

## Resolution

_(to be filled when resolved)_
