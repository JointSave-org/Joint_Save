-- Migration: Durable multi-instance API rate limiting (issue #301)
--
-- Replaces the single-instance in-memory Map in frontend/lib/rate-limit.ts with
-- an atomic, Postgres-backed rate-limit store shared across all serverless
-- instances.

CREATE TABLE IF NOT EXISTS public.api_rate_limits (
  rate_key      text        PRIMARY KEY,
  request_count integer     NOT NULL DEFAULT 1,
  window_start  timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  updated_at    timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT api_rate_limits_count_positive CHECK (request_count >= 1)
);

-- Supports periodic cleanup of expired rate-limit buckets.
CREATE INDEX IF NOT EXISTS idx_api_rate_limits_expires_at
  ON public.api_rate_limits (expires_at);

-- ── Row-Level Security ────────────────────────────────────────────────────────
-- Only the service-role client used by Next.js API routes may read or mutate
-- rate-limit counters. No anon or authenticated policies are granted.
ALTER TABLE public.api_rate_limits ENABLE ROW LEVEL SECURITY;

-- ── Atomic consume RPC ────────────────────────────────────────────────────────
-- Atomically increments (or resets when expired) the request counter for
-- `p_key` within a fixed window of `p_window_ms` milliseconds.
--
-- Uses a single INSERT ... ON CONFLICT DO UPDATE so concurrent requests across
-- multiple serverless instances serialize cleanly at the row level without
-- lost updates or race conditions.
CREATE OR REPLACE FUNCTION public.consume_rate_limit(
  p_key       text,
  p_limit     integer,
  p_window_ms integer
)
RETURNS TABLE (
  allowed        boolean,
  remaining      integer,
  reset_at       timestamptz,
  retry_after_ms integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now        timestamptz := now();
  v_window     interval    := make_interval(secs => GREATEST(p_window_ms, 1) / 1000.0);
  v_limit      integer     := GREATEST(p_limit, 1);
  v_count      integer;
  v_expires_at timestamptz;
BEGIN
  INSERT INTO public.api_rate_limits AS rl (
    rate_key,
    request_count,
    window_start,
    expires_at,
    updated_at
  )
  VALUES (
    p_key,
    1,
    v_now,
    v_now + v_window,
    v_now
  )
  ON CONFLICT (rate_key) DO UPDATE
  SET
    request_count = CASE
      WHEN rl.expires_at <= v_now THEN 1
      ELSE LEAST(rl.request_count + 1, v_limit + 1)
    END,
    window_start = CASE
      WHEN rl.expires_at <= v_now THEN v_now
      ELSE rl.window_start
    END,
    expires_at = CASE
      WHEN rl.expires_at <= v_now THEN v_now + v_window
      ELSE rl.expires_at
    END,
    updated_at = v_now
  RETURNING rl.request_count, rl.expires_at
  INTO v_count, v_expires_at;

  RETURN QUERY
  SELECT
    (v_count <= v_limit) AS allowed,
    GREATEST(0, v_limit - v_count) AS remaining,
    v_expires_at AS reset_at,
    CASE
      WHEN v_count <= v_limit THEN 0
      ELSE GREATEST(0, CEIL(EXTRACT(EPOCH FROM (v_expires_at - v_now)) * 1000)::integer)
    END AS retry_after_ms;
END;
$$;

-- ── Garbage collection helper ─────────────────────────────────────────────────
-- Removes expired buckets to keep the table compact over time.
CREATE OR REPLACE FUNCTION public.prune_expired_rate_limits()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_deleted integer;
BEGIN
  DELETE FROM public.api_rate_limits
  WHERE expires_at <= now();

  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;

-- Restrict RPC execution strictly to the backend service_role.
REVOKE ALL ON FUNCTION public.consume_rate_limit(text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_rate_limit(text, integer, integer) TO service_role;

REVOKE ALL ON FUNCTION public.prune_expired_rate_limits() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prune_expired_rate_limits() TO service_role;
