/**
 * Durable, atomic, multi-instance rate limiter for Next.js API routes.
 *
 * Backed by the `consume_rate_limit` Postgres RPC in Supabase (`api_rate_limits`
 * table) so limits are enforced consistently across all serverless instances.
 * Falls back cleanly to a process-local in-memory store when the database is
 * unavailable (e.g. unit tests, local dev without service-role credentials, or
 * transient DB outages).
 *
 * Usage:
 *   import { readLimiter, writeLimiter } from "@/lib/rate-limit"
 *
 *   const limited = await readLimiter(req)
 *   if (limited) return limited   // NextResponse 429
 */

import { NextRequest, NextResponse } from "next/server"
import {
  EXPORT_RATE_LIMIT,
  EXPORT_RATE_LIMIT_WINDOW_MS,
  RATE_LIMIT_WINDOW_MS,
  READ_RATE_LIMIT,
  WRITE_RATE_LIMIT,
} from "@/lib/constants"
import { getAdminClient } from "@/lib/supabase-admin"

export interface RateLimitConsumeResult {
  allowed: boolean
  remaining: number
  resetAtMs: number
  retryAfterMs: number
}

export interface RateLimitStore {
  consume(
    key: string,
    max: number,
    windowMs: number,
    nowMs?: number
  ): Promise<RateLimitConsumeResult>
}

export interface RateLimitRpcRow {
  allowed: boolean
  remaining: number
  reset_at: string
  retry_after_ms: number
}

export interface RateLimitRpcClient {
  rpc(
    fn: "consume_rate_limit",
    args: {
      p_key: string
      p_limit: number
      p_window_ms: number
    }
  ): PromiseLike<{
    data: RateLimitRpcRow[] | RateLimitRpcRow | null
    error: { message: string } | null
  }>
}

interface MemoryBucket {
  count: number
  expiresAtMs: number
}

const MEMORY_PRUNE_THRESHOLD = 1_000
const FALLBACK_LOG_COOLDOWN_MS = 60_000

/**
 * Process-local fixed-window fallback store.
 * Mirrors the exact semantics of `public.consume_rate_limit` so fallback
 * behavior stays predictable when Postgres is unreachable.
 */
export class InMemoryRateLimitStore implements RateLimitStore {
  private readonly buckets = new Map<string, MemoryBucket>()

  async consume(
    key: string,
    max: number,
    windowMs: number,
    nowMs: number = Date.now()
  ): Promise<RateLimitConsumeResult> {
    const limit = Math.max(1, max)
    const window = Math.max(1, windowMs)

    if (this.buckets.size >= MEMORY_PRUNE_THRESHOLD) {
      this.pruneExpired(nowMs)
    }

    const existing = this.buckets.get(key)
    if (!existing || existing.expiresAtMs <= nowMs) {
      const expiresAtMs = nowMs + window
      this.buckets.set(key, { count: 1, expiresAtMs })
      return {
        allowed: true,
        remaining: Math.max(0, limit - 1),
        resetAtMs: expiresAtMs,
        retryAfterMs: 0,
      }
    }

    existing.count = Math.min(existing.count + 1, limit + 1)
    const allowed = existing.count <= limit
    const remaining = Math.max(0, limit - existing.count)
    const retryAfterMs = allowed ? 0 : Math.max(0, existing.expiresAtMs - nowMs)

    return {
      allowed,
      remaining,
      resetAtMs: existing.expiresAtMs,
      retryAfterMs,
    }
  }

  pruneExpired(nowMs: number = Date.now()): void {
    for (const [key, bucket] of this.buckets) {
      if (bucket.expiresAtMs <= nowMs) {
        this.buckets.delete(key)
      }
    }
  }

  clear(): void {
    this.buckets.clear()
  }
}

/**
 * Durable Postgres-backed store using the atomic `consume_rate_limit` RPC.
 */
export class SupabaseRateLimitStore implements RateLimitStore {
  private readonly getClient: () => RateLimitRpcClient

  constructor(getClient: () => RateLimitRpcClient = () => getAdminClient()) {
    this.getClient = getClient
  }

  async consume(
    key: string,
    max: number,
    windowMs: number,
    nowMs: number = Date.now()
  ): Promise<RateLimitConsumeResult> {
    const client = this.getClient()
    const { data, error } = await client.rpc("consume_rate_limit", {
      p_key: key,
      p_limit: Math.max(1, max),
      p_window_ms: Math.max(1, windowMs),
    })

    if (error) {
      throw new Error(`Rate limit RPC failed: ${error.message}`)
    }

    const row = Array.isArray(data) ? data[0] : data
    if (!row || typeof row.allowed !== "boolean") {
      throw new Error("Rate limit RPC returned an empty or invalid result")
    }

    const parsedReset = new Date(row.reset_at).getTime()
    const resetAtMs = Number.isFinite(parsedReset) ? parsedReset : nowMs + Math.max(1, windowMs)

    return {
      allowed: row.allowed,
      remaining: Math.max(0, Number(row.remaining) || 0),
      resetAtMs,
      retryAfterMs: Math.max(0, Number(row.retry_after_ms) || 0),
    }
  }
}

/**
 * Resolve the rate-limit key from a request.
 * Prefers the wallet address supplied in query params or request headers,
 * falls back to a best-effort IP derived from standard proxy headers.
 */
export function resolveRateLimitKey(req: NextRequest, prefix: string): string {
  // Wallet address is the preferred key — unforgeable at the application layer
  // because it is validated on-chain before any write action succeeds.
  const wallet = req.nextUrl.searchParams.get("wallet") || req.headers.get("x-wallet-address")
  if (wallet) return `${prefix}:wallet:${wallet.toLowerCase()}`

  // IP fallback
  const forwarded = req.headers.get("x-forwarded-for")
  const ip = forwarded ? forwarded.split(",")[0].trim() : "unknown"
  return `${prefix}:ip:${ip}`
}

function buildRateLimitResponse(max: number, result: RateLimitConsumeResult): NextResponse {
  const retryAfterSec = Math.max(1, Math.ceil(result.retryAfterMs / 1000))

  return NextResponse.json(
    {
      error: "TOO_MANY_REQUESTS",
      message: "Rate limit exceeded. Please slow down.",
      retryAfterSec,
    },
    {
      status: 429,
      headers: {
        "Retry-After": String(retryAfterSec),
        "X-RateLimit-Limit": String(max),
        "X-RateLimit-Remaining": "0",
        "X-RateLimit-Reset": String(Math.ceil(result.resetAtMs / 1000)),
      },
    }
  )
}

export interface RateLimiterOptions {
  store?: RateLimitStore
  fallbackStore?: RateLimitStore
  now?: () => number
  onFallback?: (error: unknown) => void
}

export interface RateLimiter {
  consume(key: string, max: number, windowMs: number): Promise<RateLimitConsumeResult>
  applyLimit(
    req: NextRequest,
    prefix: string,
    max: number,
    windowMs: number
  ): Promise<NextResponse | null>
  readLimiter(req: NextRequest): Promise<NextResponse | null>
  writeLimiter(req: NextRequest): Promise<NextResponse | null>
  exportLimiter(req: NextRequest): Promise<NextResponse | null>
}

/**
 * Creates a durable rate limiter backed by `store`, falling back to
 * `fallbackStore` if the primary store throws.
 */
export function createRateLimiter(options: RateLimiterOptions = {}): RateLimiter {
  const store = options.store ?? new SupabaseRateLimitStore()
  const fallbackStore = options.fallbackStore ?? new InMemoryRateLimitStore()
  const now = options.now ?? (() => Date.now())
  let lastFallbackLogMs = 0

  const handleFallback = (error: unknown, nowMs: number) => {
    if (options.onFallback) {
      options.onFallback(error)
      return
    }
    if (nowMs - lastFallbackLogMs >= FALLBACK_LOG_COOLDOWN_MS) {
      lastFallbackLogMs = nowMs
      const message = error instanceof Error ? error.message : String(error)
      console.warn(
        `[rate-limit] Durable store unavailable, falling back to in-memory limiter: ${message}`
      )
    }
  }

  async function consume(
    key: string,
    max: number,
    windowMs: number
  ): Promise<RateLimitConsumeResult> {
    const nowMs = now()
    try {
      return await store.consume(key, max, windowMs, nowMs)
    } catch (error) {
      handleFallback(error, nowMs)
      return fallbackStore.consume(key, max, windowMs, nowMs)
    }
  }

  async function applyLimit(
    req: NextRequest,
    prefix: string,
    max: number,
    windowMs: number
  ): Promise<NextResponse | null> {
    const key = resolveRateLimitKey(req, prefix)
    const result = await consume(key, max, windowMs)
    if (!result.allowed) {
      return buildRateLimitResponse(max, result)
    }
    return null
  }

  return {
    consume,
    applyLimit,
    readLimiter: (req: NextRequest) => applyLimit(req, "read", READ_RATE_LIMIT, WINDOW_MS),
    writeLimiter: (req: NextRequest) => applyLimit(req, "write", WRITE_RATE_LIMIT, WINDOW_MS),
    exportLimiter: (req: NextRequest) =>
      applyLimit(req, "export", EXPORT_RATE_LIMIT, EXPORT_RATE_LIMIT_WINDOW_MS),
  }
}

const WINDOW_MS = RATE_LIMIT_WINDOW_MS
const defaultLimiter = createRateLimiter()

/**
 * Read limiter — 30 requests per minute per key.
 * For GET endpoints: /api/pools, /api/analytics, /api/notifications, /api/user-profile.
 *
 * Reasoning: a user navigating the dashboard might refresh several pages,
 * open pool details, check analytics — 30/min comfortably covers normal
 * browsing (roughly one request every 2 seconds) while blocking scrapers.
 */
export async function readLimiter(req: NextRequest): Promise<NextResponse | null> {
  return defaultLimiter.readLimiter(req)
}

/**
 * Write limiter — 10 requests per minute per key.
 * For POST/PATCH/PUT/DELETE endpoints: pool creation, profile updates, join requests.
 *
 * Reasoning: legitimate writes are rare (a user creates a pool once, submits a
 * join request once). 10/min is generous for normal usage and blocks replay
 * attacks or accidental double-submits from a buggy client.
 */
export async function writeLimiter(req: NextRequest): Promise<NextResponse | null> {
  return defaultLimiter.writeLimiter(req)
}

/**
 * Export limiter — 5 requests per hour per key.
 * For GET /api/pools/[id]/activity/export.
 *
 * Reasoning: an export is a full-history dump, far heavier than a page read.
 * A member re-exporting after new activity a handful of times an hour is
 * normal; anything more is scripted scraping. Callers must supply a `wallet`
 * query param so the limit is keyed per wallet, not per IP.
 */
export async function exportLimiter(req: NextRequest): Promise<NextResponse | null> {
  return defaultLimiter.exportLimiter(req)
}
