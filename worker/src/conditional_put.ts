/**
 * worker/src/conditional_put.ts — HTTP conditional-write header mapping (SR-05).
 *
 * Maps the standard HTTP conditional-write headers (`If-Match`, `If-None-Match`)
 * onto Cloudflare R2's `onlyIf` `R2Conditional` shape so the generic blob PUT can
 * perform an atomic compare-and-swap instead of a blind overwrite.
 *
 * R2's `onlyIf.etagMatches` / `etagDoesNotMatch` compare against the object's
 * UNQUOTED `etag` (`R2Object.etag`), whereas clients send the HTTP-quoted
 * `httpEtag` in `If-Match` (from a prior GET `ETag` header). So we strip quotes
 * (and a weak `W/` prefix) before handing the value to R2.
 *
 * `*` wildcards are out of scope (R2 has no bare-`etagMatches` equivalent for
 * them), so they are treated as "no condition" — never a fabricated 412.
 *
 * Pure module: no I/O.
 */

export interface R2ConditionalPut {
	etagMatches?: string;
	etagDoesNotMatch?: string;
}

/**
 * Strip an HTTP entity-tag down to the raw (unquoted) form R2's `etagMatches` /
 * `etagDoesNotMatch` expects. Returns `undefined` for a wildcard (`*`) or an
 * empty value — both mean "no condition".
 *
 *   "etag"    → etag
 *   W/"etag"  → etag
 *   *         → undefined
 */
export function stripEtagQuotes(value: string): string | undefined {
	let v = value.trim();
	if (v === '' || v === '*') {
		return undefined;
	}
	if (v.startsWith('W/')) {
		v = v.slice(2);
	}
	if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
		v = v.slice(1, -1);
	}
	return v === '' ? undefined : v;
}

/**
 * Build an R2 `onlyIf` condition from an incoming request's conditional headers.
 *
 * Returns `undefined` when neither `If-Match` nor `If-None-Match` is present (or
 * when they are wildcards), meaning "unconditional write". When both are present,
 * both keys ride the single condition (R2 ANDs them).
 */
export function buildConditionalPut(headers: Headers): R2ConditionalPut | undefined {
	const ifMatch = headers.get('If-Match');
	const ifNoneMatch = headers.get('If-None-Match');

	const etagMatches = ifMatch ? stripEtagQuotes(ifMatch) : undefined;
	const etagDoesNotMatch = ifNoneMatch ? stripEtagQuotes(ifNoneMatch) : undefined;

	if (etagMatches === undefined && etagDoesNotMatch === undefined) {
		return undefined;
	}

	const condition: R2ConditionalPut = {};
	if (etagMatches !== undefined) condition.etagMatches = etagMatches;
	if (etagDoesNotMatch !== undefined) condition.etagDoesNotMatch = etagDoesNotMatch;
	return condition;
}
