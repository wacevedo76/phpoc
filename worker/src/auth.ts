/**
 * worker/src/auth.ts — API-key authorization gate (SR-07: fail closed).
 *
 * Pure shared-secret auth decision for the staging Worker. Extracted from
 * index.ts during SR-07 Phase 3 to invert the fail-open guard: when
 * `PHPOC_API_KEY` is unset/empty, the Worker must REJECT all storage traffic
 * (fail closed, `503`) rather than silently skipping the check.
 *
 * No I/O, no secrets written anywhere — just the shared-secret comparison.
 */

/** Header carrying the shared secret on client requests. */
export const AUTH_HEADER = 'X-Api-Key';

/** Minimal environment surface the auth gate needs (no R2 binding). */
export interface AuthEnv {
	PHPOC_API_KEY?: string;
}

/**
 * True when a non-empty (trimmed) API key is configured.
 *
 * Empty string and whitespace-only keys are treated as unconfigured so a
 * secret accidentally set to `""` still fails closed.
 */
export function isApiKeyConfigured(env: AuthEnv): boolean {
	return typeof env.PHPOC_API_KEY === 'string' && env.PHPOC_API_KEY.trim().length > 0;
}

/**
 * Authorize a request against the configured shared secret.
 *
 * Returns `null` when the request is authorized (the router may proceed), or a
 * `Response` to return instead:
 *   - `503 Service Unavailable` when no key is configured (fail closed)
 *   - `403 Forbidden`          when a key is configured but the header is
 *                              missing or does not match
 */
export function authorize(request: Request, env: AuthEnv): Response | null {
	if (!isApiKeyConfigured(env)) {
		return new Response('Service Unavailable: API key not configured', { status: 503 });
	}

	const provided = request.headers.get(AUTH_HEADER);
	if (!provided || provided !== env.PHPOC_API_KEY) {
		return new Response('Unauthorized', { status: 403 });
	}

	return null;
}
