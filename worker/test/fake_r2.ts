/**
 * worker/test/fake_r2.ts — Stateful in-memory R2 bucket for hermetic tests.
 *
 * Implements the subset of the R2 binding the staging Worker uses — get/put/
 * delete/list — plus R2's conditional-put semantics (onlyIf.etagMatches /
 * etagDoesNotMatch compared against the UNQUOTED etag), so SR-05's atomicity
 * fix can be tested without a deployed Worker.
 *
 * Design notes:
 * - Deterministic incrementing etags ("etag-1", "etag-2", …) make precondition
 *   assertions reproducible.
 * - `failNextPut` forces the next put() to return null (a precondition failure)
 *   to simulate a lost write race.
 * - `putCalls` records every put with its options so tests can assert the exact
 *   onlyIf condition the Worker passed (the atomicity-wiring assertions C5/D4).
 *
 * This is a test double, not part of the Worker source (mirrors the SR-07 mock
 * R2Bucket pattern but stateful, so conditional writes actually behave like R2).
 */

export interface FakeOnlyIf {
  etagMatches?: string;
  etagDoesNotMatch?: string;
}

export interface FakePutCall {
  key: string;
  options?: { onlyIf?: FakeOnlyIf };
}

export interface FakeR2ListResult {
  objects: Array<{ key: string }>;
  truncated: boolean;
  cursor?: string;
}

export class FakeR2Bucket {
  private store = new Map<string, { body: string; etag: string }>();
  private etagCounter = 0;

  /** Force the next put() to return null (simulated precondition failure). */
  failNextPut = false;

  /** Every put() call, in order, with the options passed. */
  putCalls: FakePutCall[] = [];

  private nextEtag(): string {
    this.etagCounter += 1;
    return `etag-${this.etagCounter}`;
  }

  /** Current (unquoted) etag for a key, or undefined if absent. */
  lastEtag(key: string): string | undefined {
    return this.store.get(key)?.etag;
  }

  /** put() calls made to a specific key, in order. */
  putsTo(key: string): FakePutCall[] {
    return this.putCalls.filter((c) => c.key === key);
  }

  async get(key: string): Promise<FakeR2ObjectBody | null> {
    const obj = this.store.get(key);
    return obj ? new FakeR2ObjectBody(key, obj.body, obj.etag) : null;
  }

  async put(
    key: string,
    value: ArrayBuffer | string,
    options?: { onlyIf?: FakeOnlyIf },
  ): Promise<FakeR2Object | null> {
    this.putCalls.push({ key, options });

    if (this.failNextPut) {
      this.failNextPut = false;
      return null; // precondition failure (simulated)
    }

    const onlyIf = options?.onlyIf;
    if (onlyIf) {
      const currentEtag = this.store.get(key)?.etag;
      if (onlyIf.etagMatches !== undefined && currentEtag !== onlyIf.etagMatches) {
        return null; // etag changed since the read — precondition failed
      }
      if (onlyIf.etagDoesNotMatch !== undefined && currentEtag === onlyIf.etagDoesNotMatch) {
        return null; // etag still matches the forbidden value — precondition failed
      }
    }

    const body = typeof value === 'string' ? value : new TextDecoder().decode(value);
    const etag = this.nextEtag();
    this.store.set(key, { body, etag });
    return new FakeR2Object(key, etag);
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }

  async list(options?: { prefix?: string }): Promise<FakeR2ListResult> {
    const prefix = options?.prefix ?? '';
    const keys = [...this.store.keys()].filter((k) => k.startsWith(prefix));
    return { objects: keys.map((key) => ({ key })), truncated: false };
  }
}

export class FakeR2Object {
  constructor(
    public readonly key: string,
    public readonly etag: string,
  ) {}

  get httpEtag(): string {
    return `"${this.etag}"`;
  }
}

export class FakeR2ObjectBody extends FakeR2Object {
  constructor(
    key: string,
    private readonly body: string,
    etag: string,
  ) {
    super(key, etag);
  }

  async text(): Promise<string> {
    return this.body;
  }

  async json<T = unknown>(): Promise<T> {
    return JSON.parse(this.body) as T;
  }

  async arrayBuffer(): Promise<ArrayBuffer> {
    // TextEncoder().encode() always backs its Uint8Array with a real ArrayBuffer
    // (never a SharedArrayBuffer), so the cast is safe.
    return new TextEncoder().encode(this.body).buffer as ArrayBuffer;
  }
}
