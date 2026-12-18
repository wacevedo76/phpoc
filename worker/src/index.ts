/**
 * phpoc-staging Worker — stateless HTTP pass-through to R2 bucket.
 *
 * This Worker is a GENERIC HTTP-to-S3 proxy for opaque blobs, plus
 * row-level staging endpoints (ADR-025) for per-activity CRUD.
 *
 * It has NO knowledge of the phpoc encryption or blob format. Swap
 * R2 ↔ S3 ↔ Backblaze B2 by changing only the R2 binding.
 *
 * Endpoints:
 *   OPTIONS /{path}          → 204 (CORS preflight)
 *   GET /{path}              → 200 + body + ETag, or 404
 *   GET /{path} (If-None-Match) → 304 if ETag matches
 *   PUT /{path}              → 200 (store body), 412 (precondition failed), or 413
 *   DELETE /{path}           → 200 (remove blob)
 *   GET /?prefix={prefix}    → 200 + JSON array of keys
 *
 *   ── Row-Level Staging (ADR-025) → worker/src/row_level_staging.ts ──
 *   GET  /.../storage/staging/manifest          → 200 + {rows: [...], version: N}
 *   GET  /.../storage/staging/rows/{id}         → 200 + row JSON, or 404
 *   PUT  /.../storage/staging/rows/{id}         → 200 | 400 | 409
 *   DELETE /.../storage/staging/rows/{id}       → 200 | 404
 *
 * Auth:
 *   - X-Api-Key header (shared secret) — REQUIRED; fails closed (503) when
 *     PHPOC_API_KEY is unset/empty (SR-07)
 *   - /health is auth-exempt and reports auth configuration
 *   - CORS headers on all responses — enables browser-based clients
 *
 * Conditional writes (SR-05):
 *   - If-Match / If-None-Match are honored as an atomic R2 conditional write;
 *     a failed precondition returns 412 (generic blobs only).
 *   - Device-cookie PUT uses seq-based CAS with an atomic etag guard (409 on
 *     a stale seq or a lost write race).
 *
 * Methods: OPTIONS, GET, PUT, and DELETE are allowed; others return 405.
 */

import {
	ROWS_SUFFIX,
	MANIFEST_SUFFIX,
	handleGetManifest,
	handleGetRow,
	handlePutRow,
	handleDeleteRow,
} from './row_level_staging';
import { isStaleWrite, readCookieSeq } from './cookie_cas';
import { authorize, isApiKeyConfigured, AUTH_HEADER } from './auth';
import { buildConditionalPut } from './conditional_put';

// ── CORS headers ────────────────────────────────────────────────────────────
// Applied to every response so browser-based clients (web app, Flutter
// WebView) can make cross-origin requests during development and in production.

const CORS_HEADERS: Record<string, string> = {
	'Access-Control-Allow-Origin': '*',
	'Access-Control-Allow-Methods': 'GET, PUT, DELETE, OPTIONS',
	'Access-Control-Allow-Headers': `${AUTH_HEADER}, Content-Type, If-None-Match, If-Match`,
	'Access-Control-Max-Age': '86400',
};

/** Wrap a Response with CORS headers. */
function withCors(response: Response): Response {
	for (const [key, value] of Object.entries(CORS_HEADERS)) {
		response.headers.set(key, value);
	}
	return response;
}

// ── Environment ─────────────────────────────────────────────────────────────

export interface Env {
	PHPOC_BUCKET: R2Bucket;
	PHPOC_API_KEY?: string;
}

// ── Health ─────────────────────────────────────────────────────────────────

/**
 * Liveness + config assertion (SR-07). Always reachable (auth-exempt) so a
 * deploy probe can distinguish "not deployed" from "deployed but misconfigured".
 * Fails closed: `503` when PHPOC_API_KEY is unset (the service cannot serve
 * authenticated traffic), `200` otherwise.
 */
function handleHealth(env: Env): Response {
	const configured = isApiKeyConfigured(env);
	return new Response(
		JSON.stringify({ ok: configured, service: 'phpoc-staging', authConfigured: configured }),
		{ status: configured ? 200 : 503, headers: { 'Content-Type': 'application/json' } }
	);
}

// ── Router ──────────────────────────────────────────────────────────────────

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		const path = url.pathname === '/' ? '' : url.pathname.slice(1);

		// CORS preflight
		if (request.method === 'OPTIONS') {
			return withCors(new Response(null, { status: 204 }));
		}

		// Health — auth-exempt so deploy probes can detect misconfiguration.
		if (request.method === 'GET' && (path === 'health' || path.endsWith('/health'))) {
			return withCors(handleHealth(env));
		}

		// Auth — fail closed (SR-07): reject when the key is unconfigured.
		const authResponse = authorize(request, env);
		if (authResponse !== null) {
			return withCors(authResponse);
		}

		// Route
		switch (request.method) {
			case 'GET':
				if (url.searchParams.has('prefix')) {
					return withCors(await handleList(request, env, url.searchParams.get('prefix')!));
				}
				if (path.endsWith(MANIFEST_SUFFIX)) {
					return withCors(await handleGetManifest(env, path));
				}
				if (path.includes(ROWS_SUFFIX)) {
					return withCors(await handleGetRow(env, path));
				}
				return withCors(await handleGet(request, env, path));

			case 'PUT':
				if (path.includes(ROWS_SUFFIX)) {
					return withCors(await handlePutRow(request, env, path));
				}
				return withCors(await handlePut(request, env, path));

			case 'DELETE':
				if (path.includes(ROWS_SUFFIX)) {
					return withCors(await handleDeleteRow(env, path));
				}
				return withCors(await handleDelete(request, env, path));

			default:
				return withCors(new Response('Method Not Allowed', { status: 405 }));
		}
	},
};

// ── Generic Blob Handlers ───────────────────────────────────────────────────

async function handleGet(
	request: Request,
	env: Env,
	path: string,
): Promise<Response> {
	if (!path) {
		return new Response('Not Found', { status: 404 });
	}

	const object = await env.PHPOC_BUCKET.get(path);
	if (object === null) {
		return new Response('Not Found', { status: 404 });
	}

	const etag = object.httpEtag;
	const ifNoneMatch = request.headers.get('If-None-Match');
	if (ifNoneMatch && ifNoneMatch === etag) {
		return new Response(null, { status: 304, headers: { ETag: etag } });
	}

	const body = await object.arrayBuffer();
	return new Response(body, {
		status: 200,
		headers: { 'Content-Type': 'application/octet-stream', 'ETag': etag },
	});
}

async function handlePut(
	request: Request,
	env: Env,
	path: string,
): Promise<Response> {
	if (!path) {
		return new Response('Bad Request: path required', { status: 400 });
	}

	const body = await request.arrayBuffer();
	if (body.byteLength > 100 * 1024 * 1024) {
		return new Response('Payload too large', { status: 413 });
	}

	// ADR-034 P1: stale-write CAS applies ONLY to the device-cookie blob.
	if (path.endsWith(COOKIE_CAS_SUFFIX)) {
		const casResponse = await checkCookieCas(env, path, body);
		if (casResponse !== null) return casResponse;
	}

	// SR-05: honor If-Match / If-None-Match as an atomic conditional write.
	const condition = buildConditionalPut(request.headers);
	if (condition) {
		const result = await env.PHPOC_BUCKET.put(path, body, { onlyIf: condition });
		if (result === null) {
			return new Response('Precondition Failed', { status: 412 });
		}
	} else {
		await env.PHPOC_BUCKET.put(path, body);
	}
	return new Response('OK', { status: 200 });
}

// ── Device-cookie CAS guard (ADR-034 §3a / I8) ──────────────────────────────

/** Suffix-matched path for the device cookie — the one blob the Worker inspects. */
const COOKIE_CAS_SUFFIX = 'staging/blobs/device_cookie.bin';

/**
 * Apply the stale-write CAS rule to a device-cookie PUT (ADR-034 §3a / I8).
 *
 * Returns:
 *   - 409 when the incoming `seq` is stale (`<=` stored) OR when the atomic
 *     conditional write loses a race (the cookie changed between read+write,
 *     SR-05).
 *   - 200 after an atomic conditional write succeeds (SR-05).
 *   - null to fall through to the generic PUT when the cookie is legacy
 *     (no/malformed `seq` — last-write-wins, D9) or absent (first write).
 */
async function checkCookieCas(
	env: Env,
	path: string,
	body: ArrayBuffer,
): Promise<Response | null> {
	const incomingSeq = readCookieSeq(new TextDecoder().decode(body));
	if (incomingSeq === undefined) {
		return null; // legacy cookie (no/malformed seq) → last-write-wins (D9)
	}

	const existing = await env.PHPOC_BUCKET.get(path);
	if (existing === null) {
		return null; // nothing to beat — first seq-carrying write
	}

	const storedSeq = readCookieSeq(await existing.text());

	if (isStaleWrite(incomingSeq, storedSeq)) {
		return new Response(
			JSON.stringify({ error: 'Conflict: seq is not newer than existing cookie' }),
			{ status: 409, headers: { 'Content-Type': 'application/json' } }
		);
	}

	// SR-05: write atomically — condition on the etag we just read so a
	// concurrent writer can't slip in between our read and write.
	const result = await env.PHPOC_BUCKET.put(path, body, { onlyIf: { etagMatches: existing.etag } });
	if (result === null) {
		return new Response(
			JSON.stringify({ error: 'Conflict: cookie changed concurrently' }),
			{ status: 409, headers: { 'Content-Type': 'application/json' } }
		);
	}

	return new Response('OK', { status: 200 });
}

async function handleDelete(
	_request: Request,
	env: Env,
	path: string,
): Promise<Response> {
	if (!path) {
		return new Response('Bad Request: path required', { status: 400 });
	}

	await env.PHPOC_BUCKET.delete(path);
	return new Response('OK', { status: 200 });
}

async function handleList(
	_request: Request,
	env: Env,
	prefix: string,
): Promise<Response> {
	const listed = await env.PHPOC_BUCKET.list({ prefix });
	const files = listed.objects.map((obj) => obj.key).map((key) => key.slice(prefix.length));

	return new Response(JSON.stringify(files), {
		status: 200,
		headers: { 'Content-Type': 'application/json' },
	});
}
