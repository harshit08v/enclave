/**
 * ENCLAVE — Centralized Distributed Rate Limiting Engine
 *
 * Implements an atomic sliding-window rate limiter backed by Redis / Upstash REST.
 *
 * Architecture Invariants:
 * 1. Redis Cluster Compatibility: Every key used by a single Lua invocation shares
 *    the exact same Redis Cluster hash slot via dimension-specific `{hashtag}` grouping.
 * 2. True Redis Atomicity: Pruning, lockout evaluation, capacity checking, and request
 *    recording occur in a single atomic Lua script execution. No two-phase race conditions.
 * 3. Monotonic Wall-Clock Watermark: Uses Redis TIME with rollback-safe watermark clamping
 *    to handle backward NTP adjustments without score inversion.
 * 4. Sequential Multi-Dimension Pipeline: Evaluates dimensions in order of specificity.
 *    Documents fail-safe conservative overcounts if an earlier dimension records before a later rejects.
 * 5. Strict Fail-Closed Typed Errors: Returns explicit typed outcomes (REDIS_UNAVAILABLE,
 *    RATE_LIMITED, etc.). Never silently allows requests when Redis fails. No in-memory fallback.
 */

import { randomUUID } from 'node:crypto';
import { resolveRedisConfig } from './envConfig';

export type RateLimitStatus =
  | 'ALLOWED'
  | 'RATE_LIMITED'
  | 'REDIS_UNAVAILABLE'
  | 'INVALID_IDENTITY'
  | 'INVALID_POLICY'
  | 'INTERNAL_FAILURE';

export interface RateLimitDimension {
  /** Name of the dimension, e.g. 'ip', 'user', 'room', 'global' */
  name: string;
  /** Unique entity identifier, e.g. HMAC(IP), User UUID, Room ID */
  identifier: string;
  /** Sliding window duration in milliseconds (e.g. 60000 = 1 minute) */
  windowMs: number;
  /** Maximum admitted requests within the sliding window */
  maxAllowed: number;
  /** Consecutive over-limit requests required to trigger a hard lockout (0 = disabled) */
  lockoutThreshold?: number;
  /** Duration of hard lockout in milliseconds (default: 900000 = 15 minutes) */
  lockoutMs?: number;
  /** Weight / cost of this request (default: 1) */
  cost?: number;
}

export interface RateLimitResult {
  /** Typed outcome of the rate limit evaluation */
  status: RateLimitStatus;
  /** Whether the request is permitted to proceed */
  allowed: boolean;
  /** Evaluated dimension name (or the dimension that triggered rejection) */
  dimension: string;
  /** Remaining capacity in current window */
  remaining: number;
  /** Total maximum allowed in window */
  limit: number;
  /** Milliseconds until the current window resets / oldest entry expires */
  resetMs: number;
  /** Recommended Retry-After header value in seconds */
  retryAfterSeconds: number;
  /** Whether the entity is actively under hard lockout */
  isLocked: boolean;
  /** Remaining lockout duration in seconds, if locked */
  lockoutRemainingSeconds?: number;
  /** Dimension that violated the limit in a multi-dimension check */
  violatedDimension?: string;
  /** Preceding dimensions that recorded an attempt before a subsequent rejection */
  overcountedDimensions?: string[];
  /** Authoritative effective timestamp used by Redis */
  effectiveTimestampMs?: number;
  /** Whether Redis server time was clamped against the clock watermark */
  clockClamped?: boolean;
  /** Error description in case of failure */
  error?: string;
}

export interface RedisPipelineResponse<T = unknown> {
  result?: T;
  error?: string;
}

/** Function type for custom Redis fetch transport (used for testing or mock injection) */
export type RateLimitFetchTransport = (
  commands: unknown[][]
) => Promise<Array<RedisPipelineResponse>>;

export interface RateLimitEngineOptions {
  redisUrl?: string;
  redisToken?: string;
  timeoutMs?: number;
  customTransport?: RateLimitFetchTransport;
}

/**
 * Generates Redis Cluster key-slot compatible keys for an individual dimension.
 * By using `{name:identifier}` as the hash tag, all subkeys (ZSET, lockout, watermark)
 * are mathematically guaranteed to map to the same Redis Cluster hash slot.
 */
export function getDimensionKeys(dimension: RateLimitDimension): {
  zsetKey: string;
  lockKey: string;
  wmKey: string;
  violKey: string;
  hashtag: string;
} {
  const cleanName = dimension.name.trim().toLowerCase();
  const cleanId = dimension.identifier.trim();
  const hashtag = `${cleanName}:${cleanId}`;

  return {
    zsetKey: `enclave:rl:{${hashtag}}:zset`,
    lockKey: `enclave:rl:{${hashtag}}:lock`,
    wmKey: `enclave:rl:{${hashtag}}:wm`,
    violKey: `enclave:rl:{${hashtag}}:viol`,
    hashtag
  };
}

/**
 * Lua script for atomic sliding-window rate limiting with wall-clock watermark clamping.
 *
 * KEYS[1]: ZSET key (enclave:rl:{tag}:zset)
 * KEYS[2]: Lockout key (enclave:rl:{tag}:lock)
 * KEYS[3]: Watermark key (enclave:rl:{tag}:wm)
 * KEYS[4]: Violation counter key (enclave:rl:{tag}:viol)
 *
 * ARGV[1]: window_ms (number)
 * ARGV[2]: max_allowed (number)
 * ARGV[3]: lockout_threshold (number, 0 = disabled)
 * ARGV[4]: lockout_ms (number)
 * ARGV[5]: cost (number)
 * ARGV[6]: req_id (string, unique CSPRNG)
 *
 * Returns Array:
 * [1] allowed (1 = yes, 0 = no)
 * [2] remaining (number)
 * [3] retry_after_sec (number)
 * [4] is_locked (1 = locked, 0 = not locked)
 * [5] effective_now_ms (number)
 * [6] current_count (number)
 * [7] clock_status (0 = normal, 1 = clamped backward, -1 = corrupt/rejected)
 */
export const ATOMIC_SLIDING_WINDOW_LUA = `
local zset_key = KEYS[1]
local lock_key = KEYS[2]
local wm_key = KEYS[3]
local viol_key = KEYS[4]

local window_ms = tonumber(ARGV[1])
local max_allowed = tonumber(ARGV[2])
local lockout_thresh = tonumber(ARGV[3])
local lockout_ms = tonumber(ARGV[4])
local cost = tonumber(ARGV[5])
local req_id = ARGV[6]

-- 1. Check existing hard lockout
if redis.call('EXISTS', lock_key) == 1 then
  local ttl_ms = redis.call('PTTL', lock_key)
  local ttl_sec = math.max(1, math.ceil(ttl_ms / 1000))
  return { 0, 0, ttl_sec, 1, 0, 0, 0 }
end

-- 2. Obtain authoritative Redis server wall-clock time
local time = redis.call('TIME')
local redis_now_ms = (tonumber(time[1]) * 1000) + math.floor(tonumber(time[2]) / 1000)

-- 3. Clock watermark check & rollback-safe policy
local wm = redis.call('GET', wm_key)
local watermark_ms = wm and tonumber(wm) or 0
local effective_now_ms = redis_now_ms
local clock_status = 0 -- 0 = normal, 1 = clamped backward, -1 = invalid/corrupt

if watermark_ms > 0 and redis_now_ms < watermark_ms then
  local backward_diff = watermark_ms - redis_now_ms
  if backward_diff > 30000 then
    -- Severe backward clock drift (> 30s): reject conservatively
    return { 0, 0, math.ceil(window_ms / 1000), 0, redis_now_ms, 0, -1 }
  else
    -- Rollback-safe clamp: use watermark without incrementing artificially
    effective_now_ms = watermark_ms
    clock_status = 1
  end
else
  -- Forward or normal time: advance watermark
  redis.call('SET', wm_key, effective_now_ms, 'PX', window_ms * 2)
end

-- 4. Prune expired entries outside sliding window
local window_start = effective_now_ms - window_ms
redis.call('ZREMRANGEBYSCORE', zset_key, '-inf', '(' .. window_start)

-- 5. Count current active requests in window
local current_count = redis.call('ZCARD', zset_key)

-- 6. Evaluate quota
if current_count + cost > max_allowed then
  -- Calculate retry-after based on oldest entry in window
  local oldest = redis.call('ZRANGE', zset_key, 0, 0, 'WITHSCORES')
  local retry_after_sec = math.ceil(window_ms / 1000)
  if #oldest > 0 then
    local oldest_time = tonumber(oldest[2])
    local time_to_expire = oldest_time + window_ms - effective_now_ms
    if time_to_expire > 0 then
      retry_after_sec = math.max(1, math.ceil(time_to_expire / 1000))
    end
  end

  -- Track violations for lockout threshold
  if lockout_thresh > 0 then
    local violations = redis.call('INCR', viol_key)
    redis.call('PEXPIRE', viol_key, window_ms)
    if violations >= lockout_thresh then
      redis.call('SET', lock_key, 'locked', 'PX', lockout_ms)
      redis.call('DEL', viol_key)
      local lockout_sec = math.max(1, math.ceil(lockout_ms / 1000))
      return { 0, 0, lockout_sec, 1, effective_now_ms, current_count, clock_status }
    end
  end

  return { 0, 0, retry_after_sec, 0, effective_now_ms, current_count, clock_status }
end

-- 7. Record admitted request atomically
redis.call('ZADD', zset_key, effective_now_ms, req_id)
redis.call('PEXPIRE', zset_key, window_ms * 2)

-- Reset any transient violation count on admitted request
if lockout_thresh > 0 then
  redis.call('DEL', viol_key)
end

local remaining = max_allowed - (current_count + cost)
return { 1, remaining, 0, 0, effective_now_ms, current_count + cost, clock_status }
`;

/**
 * Creates a default Upstash REST pipeline transport using environment variables.
 */
export function createDefaultRedisTransport(options?: RateLimitEngineOptions): RateLimitFetchTransport {
  if (options?.customTransport) {
    return options.customTransport;
  }

  const timeoutMs = options?.timeoutMs || 2500;

  return async (commands: unknown[][]): Promise<Array<RedisPipelineResponse>> => {
    const resolved = resolveRedisConfig({
      redisUrl: options?.redisUrl,
      redisToken: options?.redisToken
    });

    const pipelineUrl = `${resolved.url}/pipeline`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(pipelineUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resolved.token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(commands),
        signal: controller.signal
      });

      if (!response.ok) {
        throw new Error(`Redis REST HTTP ${response.status} ${response.statusText}`);
      }

      const results = (await response.json()) as Array<RedisPipelineResponse>;
      if (!Array.isArray(results) || results.length === 0) {
        throw new Error('Malformed Redis pipeline response structure');
      }

      return results;
    } finally {
      clearTimeout(timer);
    }
  };
}

/**
 * Evaluates an individual rate-limiting dimension atomically in Redis.
 */
export async function evaluateRateLimitDimension(
  dimension: RateLimitDimension,
  options?: RateLimitEngineOptions
): Promise<RateLimitResult> {
  // Validate dimension policy inputs
  if (!dimension || typeof dimension !== 'object') {
    return {
      status: 'INVALID_POLICY',
      allowed: false,
      dimension: 'unknown',
      remaining: 0,
      limit: 0,
      resetMs: 0,
      retryAfterSeconds: 60,
      isLocked: false,
      error: 'Dimension configuration object is missing or null.'
    };
  }

  if (!dimension.name || !dimension.identifier) {
    return {
      status: 'INVALID_IDENTITY',
      allowed: false,
      dimension: dimension.name || 'unnamed',
      remaining: 0,
      limit: dimension.maxAllowed || 0,
      resetMs: 0,
      retryAfterSeconds: 60,
      isLocked: false,
      error: 'Dimension identifier or name is empty or missing.'
    };
  }

  if (dimension.windowMs <= 0 || dimension.maxAllowed <= 0) {
    return {
      status: 'INVALID_POLICY',
      allowed: false,
      dimension: dimension.name,
      remaining: 0,
      limit: dimension.maxAllowed,
      resetMs: 0,
      retryAfterSeconds: 60,
      isLocked: false,
      error: `Invalid windowMs (${dimension.windowMs}) or maxAllowed (${dimension.maxAllowed}).`
    };
  }

  const { zsetKey, lockKey, wmKey, violKey } = getDimensionKeys(dimension);
  const cost = dimension.cost && dimension.cost > 0 ? dimension.cost : 1;
  const lockoutThresh = dimension.lockoutThreshold && dimension.lockoutThreshold > 0 ? dimension.lockoutThreshold : 0;
  const lockoutMs = dimension.lockoutMs && dimension.lockoutMs > 0 ? dimension.lockoutMs : 900000;
  const requestId = `${Date.now()}_${randomUUID()}`;

  const transport = createDefaultRedisTransport(options);

  try {
    const pipelineResults = await transport([
      [
        'EVAL',
        ATOMIC_SLIDING_WINDOW_LUA,
        4,
        zsetKey,
        lockKey,
        wmKey,
        violKey,
        dimension.windowMs,
        dimension.maxAllowed,
        lockoutThresh,
        lockoutMs,
        cost,
        requestId
      ]
    ]);

    const firstResult = pipelineResults[0];
    if (firstResult.error) {
      return {
        status: 'INTERNAL_FAILURE',
        allowed: false,
        dimension: dimension.name,
        remaining: 0,
        limit: dimension.maxAllowed,
        resetMs: dimension.windowMs,
        retryAfterSeconds: Math.ceil(dimension.windowMs / 1000),
        isLocked: false,
        error: `Redis Lua execution error: ${firstResult.error}`
      };
    }

    const luaOut = firstResult.result as [number, number, number, number, number, number, number];
    if (!Array.isArray(luaOut) || luaOut.length < 7) {
      return {
        status: 'INTERNAL_FAILURE',
        allowed: false,
        dimension: dimension.name,
        remaining: 0,
        limit: dimension.maxAllowed,
        resetMs: dimension.windowMs,
        retryAfterSeconds: Math.ceil(dimension.windowMs / 1000),
        isLocked: false,
        error: 'Malformed response returned by Lua sliding-window script.'
      };
    }

    const [allowedNum, remaining, retryAfterSec, isLockedNum, effectiveNowMs, , clockStatus] = luaOut;
    const isAllowed = allowedNum === 1;
    const isLocked = isLockedNum === 1;

    if (clockStatus === -1) {
      return {
        status: 'INTERNAL_FAILURE',
        allowed: false,
        dimension: dimension.name,
        remaining: 0,
        limit: dimension.maxAllowed,
        resetMs: dimension.windowMs,
        retryAfterSeconds: Math.ceil(dimension.windowMs / 1000),
        isLocked: false,
        effectiveTimestampMs: effectiveNowMs,
        error: 'Clock anomaly: Redis system wall clock stepped backward by more than 30 seconds.'
      };
    }

    if (isLocked) {
      return {
        status: 'RATE_LIMITED',
        allowed: false,
        dimension: dimension.name,
        remaining: 0,
        limit: dimension.maxAllowed,
        resetMs: retryAfterSec * 1000,
        retryAfterSeconds: retryAfterSec,
        isLocked: true,
        lockoutRemainingSeconds: retryAfterSec,
        effectiveTimestampMs: effectiveNowMs,
        clockClamped: clockStatus === 1
      };
    }

    if (!isAllowed) {
      return {
        status: 'RATE_LIMITED',
        allowed: false,
        dimension: dimension.name,
        remaining: 0,
        limit: dimension.maxAllowed,
        resetMs: retryAfterSec * 1000,
        retryAfterSeconds: retryAfterSec,
        isLocked: false,
        effectiveTimestampMs: effectiveNowMs,
        clockClamped: clockStatus === 1
      };
    }

    return {
      status: 'ALLOWED',
      allowed: true,
      dimension: dimension.name,
      remaining: Math.max(0, remaining),
      limit: dimension.maxAllowed,
      resetMs: dimension.windowMs,
      retryAfterSeconds: 0,
      isLocked: false,
      effectiveTimestampMs: effectiveNowMs,
      clockClamped: clockStatus === 1
    };
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    return {
      status: 'REDIS_UNAVAILABLE',
      allowed: false,
      dimension: dimension.name,
      remaining: 0,
      limit: dimension.maxAllowed,
      resetMs: dimension.windowMs,
      retryAfterSeconds: Math.ceil(dimension.windowMs / 1000),
      isLocked: false,
      error: `Distributed rate limiting unavailable: ${errorMsg}`
    };
  }
}

/**
 * Evaluates multiple rate-limiting dimensions sequentially.
 *
 * Execution Invariants:
 * 1. Evaluates dimensions in strict order of specificity (e.g. Account -> Room -> IP -> Global).
 * 2. If any dimension rejects (or fails), execution stops immediately.
 * 3. Preceding dimensions that successfully recorded an attempt are documented in `overcountedDimensions`.
 *    This constitutes intentional fail-safe conservative accounting under policy violations.
 * 4. Never claims cross-slot atomicity; guarantees per-dimension cluster slot safety.
 */
export async function checkRateLimitSequential(
  dimensions: RateLimitDimension[],
  options?: RateLimitEngineOptions
): Promise<RateLimitResult> {
  if (!Array.isArray(dimensions) || dimensions.length === 0) {
    return {
      status: 'INVALID_POLICY',
      allowed: false,
      dimension: 'none',
      remaining: 0,
      limit: 0,
      resetMs: 0,
      retryAfterSeconds: 60,
      isLocked: false,
      error: 'No rate-limiting dimensions supplied for sequential evaluation.'
    };
  }

  const recordedDimensions: string[] = [];
  let minRemaining = Infinity;
  let maxRetryAfter = 0;
  let primaryDimension = dimensions[0].name;

  for (let i = 0; i < dimensions.length; i++) {
    const dim = dimensions[i];
    const result = await evaluateRateLimitDimension(dim, options);

    if (!result.allowed) {
      // Rejection encountered: halt pipeline immediately
      return {
        ...result,
        violatedDimension: dim.name,
        overcountedDimensions: recordedDimensions.length > 0 ? [...recordedDimensions] : undefined
      };
    }

    // Admitted on this dimension
    recordedDimensions.push(dim.name);
    minRemaining = Math.min(minRemaining, result.remaining);
    maxRetryAfter = Math.max(maxRetryAfter, result.retryAfterSeconds);
    primaryDimension = dim.name;
  }

  // All dimensions admitted
  return {
    status: 'ALLOWED',
    allowed: true,
    dimension: primaryDimension,
    remaining: minRemaining === Infinity ? 0 : minRemaining,
    limit: dimensions[0].maxAllowed,
    resetMs: dimensions[0].windowMs,
    retryAfterSeconds: 0,
    isLocked: false,
    overcountedDimensions: undefined
  };
}

/**
 * Resets an individual dimension's state (ZSET, lockout, watermark).
 * Used for testing, administrative unblocking, and successful credential resets.
 */
export async function resetRateLimitDimension(
  dimension: RateLimitDimension,
  options?: RateLimitEngineOptions
): Promise<boolean> {
  const { zsetKey, lockKey, wmKey, violKey } = getDimensionKeys(dimension);
  const transport = createDefaultRedisTransport(options);

  try {
    const results = await transport([['DEL', zsetKey, lockKey, wmKey, violKey]]);
    return Boolean(results[0]?.result);
  } catch {
    return false;
  }
}
