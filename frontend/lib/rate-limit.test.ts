// Unit tests for durable multi-instance API rate limiting (issue #301)
import { test } from "node:test"
import assert from "node:assert"
import type { NextRequest } from "next/server"
import {
  InMemoryRateLimitStore,
  SupabaseRateLimitStore,
  createRateLimiter,
  resolveRateLimitKey,
  type RateLimitRpcClient,
  type RateLimitRpcRow,
} from "./rate-limit"

/**
 * Minimal NextRequest-compatible helper for unit testing without spinning up
 * a Next.js server.
 */
function mockRequest(options: {
  url?: string
  headers?: Record<string, string>
} = {}): NextRequest {
  const url = new URL(options.url ?? "http://localhost:3000/api/pools")
  const headers = new Headers(options.headers ?? {})
  return {
    nextUrl: url,
    headers,
  } as unknown as NextRequest
}

/**
 * In-process simulation of the Postgres `api_rate_limits` table + atomic
 * `consume_rate_limit` RPC. Multiple `SupabaseRateLimitStore` instances pointing
 * at the same `FakePostgresRateLimitDb` simulate independent serverless instances
 * sharing one database.
 */
class FakePostgresRateLimitDb {
  private readonly rows = new Map<
    string,
    { request_count: number; window_start_ms: number; expires_at_ms: number }
  >()
  private nowMs: number
  public rpcCalls = 0
  public failWithError: string | null = null

  constructor(initialNowMs = 1_700_000_000_000) {
    this.nowMs = initialNowMs
  }

  now(): number {
    return this.nowMs
  }

  advance(ms: number): void {
    this.nowMs += ms
  }

  createClient(): RateLimitRpcClient {
    return {
      rpc: async (
        _fn: "consume_rate_limit",
        args: { p_key: string; p_limit: number; p_window_ms: number }
      ) => {
        this.rpcCalls++
        if (this.failWithError) {
          return { data: null, error: { message: this.failWithError } }
        }

        const now = this.nowMs
        const limit = Math.max(1, args.p_limit)
        const windowMs = Math.max(1, args.p_window_ms)

        const existing = this.rows.get(args.p_key)
        let count: number
        let expiresAtMs: number

        if (!existing || existing.expires_at_ms <= now) {
          count = 1
          expiresAtMs = now + windowMs
          this.rows.set(args.p_key, {
            request_count: count,
            window_start_ms: now,
            expires_at_ms: expiresAtMs,
          })
        } else {
          count = Math.min(existing.request_count + 1, limit + 1)
          expiresAtMs = existing.expires_at_ms
          existing.request_count = count
        }

        const allowed = count <= limit
        const row: RateLimitRpcRow = {
          allowed,
          remaining: Math.max(0, limit - count),
          reset_at: new Date(expiresAtMs).toISOString(),
          retry_after_ms: allowed ? 0 : Math.max(0, expiresAtMs - now),
        }

        return { data: [row], error: null }
      },
    }
  }
}

// ── Key resolution ────────────────────────────────────────────────────────────

test("resolveRateLimitKey prefers query wallet, then header wallet, then forwarded IP", () => {
  const fromQuery = mockRequest({
    url: "http://localhost:3000/api/pools?wallet=GABC123",
    headers: { "x-wallet-address": "GOTHER", "x-forwarded-for": "1.2.3.4" },
  })
  assert.strictEqual(resolveRateLimitKey(fromQuery, "read"), "read:wallet:gabc123")

  const fromHeader = mockRequest({
    headers: { "x-wallet-address": "GHeaderWallet", "x-forwarded-for": "1.2.3.4" },
  })
  assert.strictEqual(resolveRateLimitKey(fromHeader, "write"), "write:wallet:gheaderwallet")

  const fromIp = mockRequest({
    headers: { "x-forwarded-for": "203.0.113.10, 10.0.0.1" },
  })
  assert.strictEqual(resolveRateLimitKey(fromIp, "export"), "export:ip:203.0.113.10")

  const unknown = mockRequest()
  assert.strictEqual(resolveRateLimitKey(unknown, "read"), "read:ip:unknown")
})

// ── Multi-instance durability ─────────────────────────────────────────────────

test("two separate limiter instances sharing the DB enforce the same limit and window", async () => {
  const db = new FakePostgresRateLimitDb()

  const instanceA = createRateLimiter({
    store: new SupabaseRateLimitStore(() => db.createClient()),
    now: () => db.now(),
  })
  const instanceB = createRateLimiter({
    store: new SupabaseRateLimitStore(() => db.createClient()),
    now: () => db.now(),
  })

  const req = mockRequest({ url: "http://localhost:3000/api/pools?wallet=GSHARED" })

  // Limit = 3 across both instances combined
  assert.strictEqual(await instanceA.applyLimit(req, "write", 3, 60_000), null)
  assert.strictEqual(await instanceB.applyLimit(req, "write", 3, 60_000), null)
  assert.strictEqual(await instanceA.applyLimit(req, "write", 3, 60_000), null)

  // 4th request hits Instance B -> must be rejected with 429
  const blockedB = await instanceB.applyLimit(req, "write", 3, 60_000)
  assert.ok(blockedB !== null, "4th request on instance B should be rate-limited")
  assert.strictEqual(blockedB.status, 429)
  assert.strictEqual(blockedB.headers.get("X-RateLimit-Limit"), "3")
  assert.strictEqual(blockedB.headers.get("X-RateLimit-Remaining"), "0")
  assert.strictEqual(blockedB.headers.get("Retry-After"), "60")
  assert.strictEqual(
    blockedB.headers.get("X-RateLimit-Reset"),
    String(Math.ceil((db.now() + 60_000) / 1000))
  )

  const body = await blockedB.json()
  assert.strictEqual(body.error, "TOO_MANY_REQUESTS")
  assert.strictEqual(body.retryAfterSec, 60)

  // 5th request hits Instance A -> also rejected
  const blockedA = await instanceA.applyLimit(req, "write", 3, 60_000)
  assert.ok(blockedA !== null, "5th request on instance A should also be rate-limited")
  assert.strictEqual(blockedA.status, 429)
  assert.strictEqual(db.rpcCalls, 5)
})

test("concurrent requests across two instances atomically allow exactly the configured limit", async () => {
  const db = new FakePostgresRateLimitDb()

  const instanceA = createRateLimiter({
    store: new SupabaseRateLimitStore(() => db.createClient()),
    now: () => db.now(),
  })
  const instanceB = createRateLimiter({
    store: new SupabaseRateLimitStore(() => db.createClient()),
    now: () => db.now(),
  })

  const req = mockRequest({ headers: { "x-wallet-address": "GCONCURRENT" } })
  const limit = 4
  const totalRequests = 10

  const responses = await Promise.all(
    Array.from({ length: totalRequests }, (_, i) => {
      const limiter = i % 2 === 0 ? instanceA : instanceB
      return limiter.applyLimit(req, "write", limit, 60_000)
    })
  )

  const allowedCount = responses.filter((res) => res === null).length
  const blockedCount = responses.filter((res) => res !== null && res.status === 429).length

  assert.strictEqual(allowedCount, limit)
  assert.strictEqual(blockedCount, totalRequests - limit)
})

// ── Window reset & key isolation ──────────────────────────────────────────────

test("window resets cleanly after expiration and allows requests again", async () => {
  const db = new FakePostgresRateLimitDb()
  const instanceA = createRateLimiter({
    store: new SupabaseRateLimitStore(() => db.createClient()),
    now: () => db.now(),
  })
  const instanceB = createRateLimiter({
    store: new SupabaseRateLimitStore(() => db.createClient()),
    now: () => db.now(),
  })

  const req = mockRequest({ url: "http://localhost:3000/api/pools?wallet=GRESET" })

  assert.strictEqual(await instanceA.applyLimit(req, "read", 2, 10_000), null)
  assert.strictEqual(await instanceB.applyLimit(req, "read", 2, 10_000), null)

  // Still inside window (9s elapsed) -> blocked with Retry-After: 1
  db.advance(9_000)
  const stillBlocked = await instanceA.applyLimit(req, "read", 2, 10_000)
  assert.ok(stillBlocked !== null)
  assert.strictEqual(stillBlocked.status, 429)
  assert.strictEqual(stillBlocked.headers.get("Retry-After"), "1")

  // Cross the 10s boundary -> window resets atomically
  db.advance(1_000)
  assert.strictEqual(await instanceB.applyLimit(req, "read", 2, 10_000), null)
  assert.strictEqual(await instanceA.applyLimit(req, "read", 2, 10_000), null)

  // 3rd request in the new window is blocked again
  const blockedAgain = await instanceB.applyLimit(req, "read", 2, 10_000)
  assert.ok(blockedAgain !== null)
  assert.strictEqual(blockedAgain.status, 429)
})

test("different keys and prefixes are tracked independently", async () => {
  const db = new FakePostgresRateLimitDb()
  const limiter = createRateLimiter({
    store: new SupabaseRateLimitStore(() => db.createClient()),
    now: () => db.now(),
  })

  const reqA = mockRequest({ url: "http://localhost:3000/api/pools?wallet=GWALLET_A" })
  const reqB = mockRequest({ url: "http://localhost:3000/api/pools?wallet=GWALLET_B" })

  assert.strictEqual(await limiter.applyLimit(reqA, "write", 1, 60_000), null)
  assert.ok((await limiter.applyLimit(reqA, "write", 1, 60_000)) !== null)

  // Same wallet on a different prefix ("read") is unaffected
  assert.strictEqual(await limiter.applyLimit(reqA, "read", 1, 60_000), null)
  // Different wallet on "write" is unaffected
  assert.strictEqual(await limiter.applyLimit(reqB, "write", 1, 60_000), null)
})

// ── Fallback behavior ─────────────────────────────────────────────────────────

test("falls back cleanly to in-memory store when DB RPC fails", async () => {
  const db = new FakePostgresRateLimitDb()
  db.failWithError = "connection refused"

  const fallbackErrors: unknown[] = []
  let clockMs = 1_700_000_000_000
  const fallbackStore = new InMemoryRateLimitStore()

  const limiter = createRateLimiter({
    store: new SupabaseRateLimitStore(() => db.createClient()),
    fallbackStore,
    now: () => clockMs,
    onFallback: (err) => fallbackErrors.push(err),
  })

  const req = mockRequest({ headers: { "x-forwarded-for": "198.51.100.7" } })

  // Even though DB is down, requests are still rate-limited via fallback store
  assert.strictEqual(await limiter.applyLimit(req, "write", 2, 30_000), null)
  assert.strictEqual(await limiter.applyLimit(req, "write", 2, 30_000), null)

  const blocked = await limiter.applyLimit(req, "write", 2, 30_000)
  assert.ok(blocked !== null, "fallback limiter should enforce max requests")
  assert.strictEqual(blocked.status, 429)
  assert.strictEqual(fallbackErrors.length, 3)

  // Fallback window also resets after expiration
  clockMs += 30_000
  assert.strictEqual(await limiter.applyLimit(req, "write", 2, 30_000), null)
})

test("falls back cleanly when Supabase client initialization throws (missing env vars)", async () => {
  const fallbackErrors: unknown[] = []
  const limiter = createRateLimiter({
    store: new SupabaseRateLimitStore(() => {
      throw new Error("Missing Supabase service-role env vars")
    }),
    fallbackStore: new InMemoryRateLimitStore(),
    onFallback: (err) => fallbackErrors.push(err),
  })

  const req = mockRequest({ url: "http://localhost:3000/api/pools?wallet=GDEV" })
  assert.strictEqual(await limiter.applyLimit(req, "read", 1, 60_000), null)

  const blocked = await limiter.applyLimit(req, "read", 1, 60_000)
  assert.ok(blocked !== null)
  assert.strictEqual(blocked.status, 429)
  assert.strictEqual(fallbackErrors.length, 2)
})

test("SupabaseRateLimitStore handles single-object RPC responses and rejects empty data", async () => {
  const singleRowStore = new SupabaseRateLimitStore(() => ({
    rpc: async () => ({
      data: {
        allowed: true,
        remaining: 4,
        reset_at: "2026-08-29T00:01:00.000Z",
        retry_after_ms: 0,
      },
      error: null,
    }),
  }))

  const res = await singleRowStore.consume("read:wallet:g1", 5, 60_000)
  assert.strictEqual(res.allowed, true)
  assert.strictEqual(res.remaining, 4)
  assert.strictEqual(res.resetAtMs, Date.parse("2026-08-29T00:01:00.000Z"))

  const emptyDataStore = new SupabaseRateLimitStore(() => ({
    rpc: async () => ({ data: [], error: null }),
  }))

  await assert.rejects(
    () => emptyDataStore.consume("read:wallet:g1", 5, 60_000),
    /empty or invalid result/
  )
})

test("InMemoryRateLimitStore prunes expired buckets and resets on clear()", async () => {
  const store = new InMemoryRateLimitStore()
  const t0 = 1_700_000_000_000

  const r1 = await store.consume("k1", 1, 5_000, t0)
  assert.strictEqual(r1.allowed, true)
  assert.strictEqual(r1.remaining, 0)

  const r2 = await store.consume("k1", 1, 5_000, t0 + 1_000)
  assert.strictEqual(r2.allowed, false)
  assert.strictEqual(r2.retryAfterMs, 4_000)

  // Prune after window expires
  store.pruneExpired(t0 + 5_000)
  const r3 = await store.consume("k1", 1, 5_000, t0 + 5_000)
  assert.strictEqual(r3.allowed, true)

  // Clear resets active bucket immediately
  store.clear()
  const r4 = await store.consume("k1", 1, 5_000, t0 + 5_001)
  assert.strictEqual(r4.allowed, true)
})
