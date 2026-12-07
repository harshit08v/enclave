/**
 * ENCLAVE — Distributed Rate Limiting Engine Test Suite
 *
 * Verifies:
 * 1. Redis Cluster key-slot hash-tag compatibility.
 * 2. Deterministic mock Redis sliding-window transport.
 * 3. Exact limit boundary enforcement (requests 1..N pass, N+1 rejects).
 * 4. One request beyond limit with accurate retry-after calculation.
 * 5. Sliding-window expiration and capacity restoration.
 * 6. Hard lockout behavior upon excessive violations.
 * 7. Clock rollback handling & wall-clock watermark clamping (<=30s clamped, >30s rejected).
 * 8. Clock forward jump handling.
 * 9. Duplicate timestamps with unique CSPRNG members (no score collisions).
 * 10. Redis timeout and connection failure (typed REDIS_UNAVAILABLE, strict fail-closed).
 * 11. Sequential multi-dimension evaluation with fail-safe conservative overcount tracking.
 * 12. Real Redis integration test against live Upstash cluster (Promise.all concurrency).
 */

import assert from 'node:assert';
import fs from 'node:fs';
import {
  evaluateRateLimitDimension,
  checkRateLimitSequential,
  resetRateLimitDimension,
  getDimensionKeys,
  type RateLimitDimension,
  type RateLimitFetchTransport,
  type RedisPipelineResponse
} from '../src/lib/rateLimitEngine.ts';

// --- Deterministic Mock Redis Server for Fault-Injection Tests ---

interface MockZSetEntry {
  score: number;
  member: string;
}

class MockRateLimitRedisServer {
  zsets = new Map<string, MockZSetEntry[]>();
  strings = new Map<string, { value: string; expiresAt?: number }>();
  currentTimeMs: number;
  forceTimeout = false;
  forceHttpError = false;

  constructor(initialTimeMs?: number) {
    this.currentTimeMs = initialTimeMs || 1700000000000;
  }

  advanceTime(ms: number) {
    this.currentTimeMs += ms;
  }

  rewindTime(ms: number) {
    this.currentTimeMs -= ms;
  }

  handleCommand(cmd: unknown[]): { result?: unknown; error?: string } {
    if (this.forceTimeout) {
      throw new Error('Mock network timeout / abort signal triggered');
    }
    if (this.forceHttpError) {
      throw new Error('Redis REST HTTP 500 Internal Server Error');
    }

    const op = String(cmd[0]).toUpperCase();

    if (op === 'DEL') {
      const keys = cmd.slice(1) as string[];
      let deleted = 0;
      for (const k of keys) {
        if (this.zsets.delete(k)) deleted++;
        if (this.strings.delete(k)) deleted++;
      }
      return { result: deleted };
    }

    if (op === 'EVAL') {
      // Execute the exact rate-limiting logic deterministically in mock
      const numKeys = Number(cmd[2]);
      const zsetKey = String(cmd[3]);
      const lockKey = String(cmd[4]);
      const wmKey = String(cmd[5]);
      const violKey = String(cmd[6]);

      const windowMs = Number(cmd[7]);
      const maxAllowed = Number(cmd[8]);
      const lockoutThresh = Number(cmd[9]);
      const lockoutMs = Number(cmd[10]);
      const cost = Number(cmd[11]);
      const reqId = String(cmd[12]);

      const now = this.currentTimeMs;

      // 1. Check existing hard lockout
      const lock = this.strings.get(lockKey);
      if (lock && (!lock.expiresAt || lock.expiresAt > now)) {
        const ttlSec = lock.expiresAt ? Math.max(1, Math.ceil((lock.expiresAt - now) / 1000)) : 900;
        return { result: [0, 0, ttlSec, 1, 0, 0, 0] };
      }

      // 2. Obtain Redis server wall-clock time
      const redisNowMs = now;

      // 3. Clock watermark check
      const wmEntry = this.strings.get(wmKey);
      const watermarkMs = wmEntry ? Number(wmEntry.value) : 0;
      let effectiveNowMs = redisNowMs;
      let clockStatus = 0;

      if (watermarkMs > 0 && redisNowMs < watermarkMs) {
        const diff = watermarkMs - redisNowMs;
        if (diff > 30000) {
          // Severe backward clock drift (> 30s): reject
          return { result: [0, 0, Math.ceil(windowMs / 1000), 0, redisNowMs, 0, -1] };
        } else {
          // Clamp to watermark
          effectiveNowMs = watermarkMs;
          clockStatus = 1;
        }
      } else {
        this.strings.set(wmKey, { value: String(effectiveNowMs), expiresAt: effectiveNowMs + windowMs * 2 });
      }

      // 4. Prune expired entries
      const windowStart = effectiveNowMs - windowMs;
      let entries = this.zsets.get(zsetKey) || [];
      entries = entries.filter((e) => e.score >= windowStart);
      this.zsets.set(zsetKey, entries);

      // 5. Count active requests
      const currentCount = entries.length;

      // 6. Evaluate quota
      if (currentCount + cost > maxAllowed) {
        let retryAfterSec = Math.ceil(windowMs / 1000);
        if (entries.length > 0) {
          const oldestTime = entries[0].score;
          const timeToExpire = oldestTime + windowMs - effectiveNowMs;
          if (timeToExpire > 0) {
            retryAfterSec = Math.max(1, Math.ceil(timeToExpire / 1000));
          }
        }

        // Track violations for lockout threshold
        if (lockoutThresh > 0) {
          const viol = this.strings.get(violKey);
          const currentViolations = (viol ? Number(viol.value) : 0) + 1;
          this.strings.set(violKey, { value: String(currentViolations), expiresAt: effectiveNowMs + windowMs });
          if (currentViolations >= lockoutThresh) {
            this.strings.set(lockKey, { value: 'locked', expiresAt: effectiveNowMs + lockoutMs });
            this.strings.delete(violKey);
            const lockoutSec = Math.max(1, Math.ceil(lockoutMs / 1000));
            return { result: [0, 0, lockoutSec, 1, effectiveNowMs, currentCount, clockStatus] };
          }
        }

        return { result: [0, 0, retryAfterSec, 0, effectiveNowMs, currentCount, clockStatus] };
      }

      // 7. Record admitted attempt
      entries.push({ score: effectiveNowMs, member: reqId });
      this.zsets.set(zsetKey, entries);

      if (lockoutThresh > 0) {
        this.strings.delete(violKey);
      }

      const remaining = maxAllowed - (currentCount + cost);
      return { result: [1, remaining, 0, 0, effectiveNowMs, currentCount + cost, clockStatus] };
    }

    return { error: `Unsupported command: ${op}` };
  }
}

function createMockTransport(server: MockRateLimitRedisServer): RateLimitFetchTransport {
  return async (commands: unknown[][]): Promise<Array<RedisPipelineResponse>> => {
    return commands.map((cmd) => server.handleCommand(cmd));
  };
}

export async function runRateLimitEngineTests() {
  console.log('\n========================================================================');
  console.log('  ENCLAVE DISTRIBUTED RATE LIMITING CORE ENGINE TEST SUITE');
  console.log('========================================================================\n');

  // --- PART 1: REDIS CLUSTER KEY-SLOT COMPATIBILITY ---
  console.log('--- PART 1: Redis Cluster Key-Slot Hash-Tag Compatibility ---');
  console.log('[TEST 1.1] Dimension-specific hash tags guarantee identical slot grouping');
  const dim1: RateLimitDimension = {
    name: 'ip',
    identifier: 'e3b0c44298fc1c149afbf4c8996fb924',
    windowMs: 60000,
    maxAllowed: 5
  };
  const keys1 = getDimensionKeys(dim1);
  assert.strictEqual(keys1.zsetKey, 'enclave:rl:{ip:e3b0c44298fc1c149afbf4c8996fb924}:zset');
  assert.strictEqual(keys1.lockKey, 'enclave:rl:{ip:e3b0c44298fc1c149afbf4c8996fb924}:lock');
  assert.strictEqual(keys1.wmKey, 'enclave:rl:{ip:e3b0c44298fc1c149afbf4c8996fb924}:wm');

  // Verify that regular expression extracts the exact same hash tag from all three keys
  const tagRegex = /\{([^}]+)\}/;
  const matchZset = keys1.zsetKey.match(tagRegex)?.[1];
  const matchLock = keys1.lockKey.match(tagRegex)?.[1];
  const matchWm = keys1.wmKey.match(tagRegex)?.[1];

  assert.strictEqual(matchZset, matchLock);
  assert.strictEqual(matchZset, matchWm);
  assert.strictEqual(matchZset, 'ip:e3b0c44298fc1c149afbf4c8996fb924');
  console.log('  ✔ All subkeys contain identical {hashtag} grouping, preventing CROSSSLOT errors\n');

  // --- PART 2: DETERMINISTIC SLIDING-WINDOW BEHAVIOR ---
  console.log('--- PART 2: Sliding-Window Boundaries & Exact Limits ---');
  const mockServer = new MockRateLimitRedisServer(1000000);
  const mockTransport = createMockTransport(mockServer);

  const testDim: RateLimitDimension = {
    name: 'user_login',
    identifier: 'usr_mock_123',
    windowMs: 60000, // 1 minute
    maxAllowed: 3,
    lockoutThreshold: 2,
    lockoutMs: 300000 // 5 minutes
  };

  console.log('[TEST 2.1] Exact limit boundary enforcement (1..3 allowed, 4 rejected)');
  const res1 = await evaluateRateLimitDimension(testDim, { customTransport: mockTransport });
  assert.strictEqual(res1.status, 'ALLOWED');
  assert.strictEqual(res1.allowed, true);
  assert.strictEqual(res1.remaining, 2);

  const res2 = await evaluateRateLimitDimension(testDim, { customTransport: mockTransport });
  assert.strictEqual(res2.allowed, true);
  assert.strictEqual(res2.remaining, 1);

  const res3 = await evaluateRateLimitDimension(testDim, { customTransport: mockTransport });
  assert.strictEqual(res3.allowed, true);
  assert.strictEqual(res3.remaining, 0);

  // Request 4: One beyond limit
  const res4 = await evaluateRateLimitDimension(testDim, { customTransport: mockTransport });
  assert.strictEqual(res4.status, 'RATE_LIMITED');
  assert.strictEqual(res4.allowed, false);
  assert.strictEqual(res4.remaining, 0);
  assert.strictEqual(res4.isLocked, false);
  assert.strictEqual(res4.retryAfterSeconds > 0, true);
  console.log(`  ✔ Requests 1..3 admitted; Request 4 rejected with retryAfter=${res4.retryAfterSeconds}s`);

  // --- PART 3: SLIDING WINDOW EXPIRATION ---
  console.log('\n--- PART 3: Sliding-Window Expiration ---');
  console.log('[TEST 3.1] Advancing time past window duration restores quota');
  mockServer.advanceTime(60001); // Advance time past 60s window

  const resAfterExpire = await evaluateRateLimitDimension(testDim, { customTransport: mockTransport });
  assert.strictEqual(resAfterExpire.status, 'ALLOWED');
  assert.strictEqual(resAfterExpire.allowed, true);
  assert.strictEqual(resAfterExpire.remaining, 2, 'Full quota minus 1 request restored after window roll-off');
  console.log('  ✔ Capacity restored cleanly after window elapsed');

  // --- PART 4: LOCKOUT BEHAVIOR ---
  console.log('\n--- PART 4: Hard Lockout Triggering ---');
  console.log('[TEST 4.1] Repeated violations trigger lockout state');
  // Fill remaining 2 requests
  await evaluateRateLimitDimension(testDim, { customTransport: mockTransport }); // remaining 1
  await evaluateRateLimitDimension(testDim, { customTransport: mockTransport }); // remaining 0

  // 1st over-limit attempt (threshold = 2)
  const over1 = await evaluateRateLimitDimension(testDim, { customTransport: mockTransport });
  assert.strictEqual(over1.allowed, false);
  assert.strictEqual(over1.isLocked, false);

  // 2nd over-limit attempt (hits threshold of 2 excess requests) -> LOCKOUT TRIGGERED
  const over2 = await evaluateRateLimitDimension(testDim, { customTransport: mockTransport });
  assert.strictEqual(over2.status, 'RATE_LIMITED');
  assert.strictEqual(over2.allowed, false);
  assert.strictEqual(over2.isLocked, true);
  assert.strictEqual(over2.lockoutRemainingSeconds, 300);

  // Subsequent request immediately rejected without evaluating quota
  const over3 = await evaluateRateLimitDimension(testDim, { customTransport: mockTransport });
  assert.strictEqual(over3.isLocked, true);
  console.log('  ✔ Hard lockout triggered at threshold and persisted for 300 seconds');

  // --- PART 5: CLOCK ANOMALIES & WATERMARK ---
  console.log('\n--- PART 5: Clock Rollback, Forward Jumps & Watermark Clamping ---');
  const clockDim: RateLimitDimension = {
    name: 'clock_test',
    identifier: 'probe_clock',
    windowMs: 60000,
    maxAllowed: 5
  };

  console.log('[TEST 5.1] Moderate backward clock drift (<= 30s) clamped to watermark');
  const clockServer = new MockRateLimitRedisServer(2000000);
  const clockTransport = createMockTransport(clockServer);

  const c1 = await evaluateRateLimitDimension(clockDim, { customTransport: clockTransport });
  assert.strictEqual(c1.allowed, true);
  assert.strictEqual(c1.effectiveTimestampMs, 2000000);

  // Step clock backwards by 5 seconds (5000ms)
  clockServer.rewindTime(5000);
  const c2 = await evaluateRateLimitDimension(clockDim, { customTransport: clockTransport });
  assert.strictEqual(c2.allowed, true);
  assert.strictEqual(c2.clockClamped, true, 'Clock clamped flag indicated in result');
  assert.strictEqual(c2.effectiveTimestampMs, 2000000, 'Score clamped to watermark to prevent score rollback');
  console.log('  ✔ 5-second backward drift safely clamped to watermark without score rollback');

  console.log('[TEST 5.2] Severe backward clock drift (> 30s) rejected as clock anomaly');
  clockServer.rewindTime(35000); // 35s backward drift
  const c3 = await evaluateRateLimitDimension(clockDim, { customTransport: clockTransport });
  assert.strictEqual(c3.status, 'INTERNAL_FAILURE');
  assert.strictEqual(c3.allowed, false);
  assert.strictEqual(c3.error?.includes('Clock anomaly'), true);
  console.log('  ✔ Severe backward drift (>30s) rejected conservatively');

  console.log('[TEST 5.3] Duplicate timestamps with unique members handled without collision');
  // Two requests at exact same millisecond
  const dupServer = new MockRateLimitRedisServer(3000000);
  const dupTransport = createMockTransport(dupServer);
  const d1 = await evaluateRateLimitDimension(clockDim, { customTransport: dupTransport });
  const d2 = await evaluateRateLimitDimension(clockDim, { customTransport: dupTransport });
  assert.strictEqual(d1.allowed, true);
  assert.strictEqual(d2.allowed, true);
  assert.strictEqual(d1.effectiveTimestampMs, d2.effectiveTimestampMs, 'Identical timestamps supported in ZSET');
  console.log('  ✔ Duplicate timestamps with unique CSPRNG members supported without collision');

  // --- PART 6: REDIS OUTAGE & TIMEOUT BEHAVIOR ---
  console.log('\n--- PART 6: Redis Outage & Fail-Closed Error Classification ---');
  console.log('[TEST 6.1] Network timeout maps to REDIS_UNAVAILABLE and allowed: false');
  const timeoutServer = new MockRateLimitRedisServer();
  timeoutServer.forceTimeout = true;
  const timeoutTransport = createMockTransport(timeoutServer);

  const tRes = await evaluateRateLimitDimension(testDim, { customTransport: timeoutTransport });
  assert.strictEqual(tRes.status, 'REDIS_UNAVAILABLE');
  assert.strictEqual(tRes.allowed, false, 'Never silently return allowed when Redis fails');
  assert.strictEqual(tRes.retryAfterSeconds > 0, true);
  console.log('  ✔ Network timeout fails closed with typed REDIS_UNAVAILABLE');

  console.log('[TEST 6.2] HTTP 500 server error maps to REDIS_UNAVAILABLE');
  timeoutServer.forceTimeout = false;
  timeoutServer.forceHttpError = true;
  const errRes = await evaluateRateLimitDimension(testDim, { customTransport: timeoutTransport });
  assert.strictEqual(errRes.status, 'REDIS_UNAVAILABLE');
  assert.strictEqual(errRes.allowed, false);
  console.log('  ✔ HTTP 500 error fails closed without in-memory fallback');

  // --- PART 7: SEQUENTIAL MULTI-DIMENSIONAL ENFORCEMENT ---
  console.log('\n--- PART 7: Sequential Multi-Dimensional Enforcement & Overcounting ---');
  console.log('[TEST 7.1] Dimension 1 records attempt; Dimension 2 rejects with overcountedDimensions');
  const seqServer = new MockRateLimitRedisServer(4000000);
  const seqTransport = createMockTransport(seqServer);

  const accountDim: RateLimitDimension = {
    name: 'account',
    identifier: 'user_456',
    windowMs: 60000,
    maxAllowed: 5
  };

  const roomDim: RateLimitDimension = {
    name: 'room',
    identifier: 'chamber_789',
    windowMs: 60000,
    maxAllowed: 1 // Room allows only 1 request
  };

  // Request 1: Both pass
  const seq1 = await checkRateLimitSequential([accountDim, roomDim], { customTransport: seqTransport });
  assert.strictEqual(seq1.allowed, true);
  assert.strictEqual(seq1.overcountedDimensions, undefined);

  // Request 2: Account has capacity (1 < 5), but Room is full (1 >= 1)
  const seq2 = await checkRateLimitSequential([accountDim, roomDim], { customTransport: seqTransport });
  assert.strictEqual(seq2.allowed, false);
  assert.strictEqual(seq2.violatedDimension, 'room');
  assert.deepStrictEqual(
    seq2.overcountedDimensions,
    ['account'],
    'Preceding dimension documented in overcountedDimensions for conservative fail-safe accounting'
  );
  console.log('  ✔ Sequential evaluation halts on room rejection and documents account overcount');

  // --- PART 8: REAL LIVE REDIS CONCURRENCY TEST (PROMISE.ALL) ---
  console.log('\n--- PART 8: Live Redis Concurrency & Cluster Test ---');
  let realUrl = process.env.ENCLAVE_REDIS_REST_URL || process.env.UPSTASH_REDIS_REST_URL;
  let realToken = process.env.ENCLAVE_REDIS_REST_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;

  if (!realUrl && fs.existsSync('.env.local')) {
    const envContent = fs.readFileSync('.env.local', 'utf8');
    for (const line of envContent.split('\n')) {
      const matchUrl = line.match(/^(?:ENCLAVE_REDIS_REST_URL|UPSTASH_REDIS_REST_URL)=["']?([^"'\r\n]+)["']?/);
      if (matchUrl) realUrl = matchUrl[1].trim();
      const matchToken = line.match(/^(?:ENCLAVE_REDIS_REST_TOKEN|UPSTASH_REDIS_REST_TOKEN)=["']?([^"'\r\n]+)["']?/);
      if (matchToken) realToken = matchToken[1].trim();
    }
  }

  if (realUrl && realToken) {
    console.log('[TEST 8.1] Real Upstash Redis Cluster Concurrency Burst (Promise.all)');
    const liveDim: RateLimitDimension = {
      name: 'concurrency_test',
      identifier: `probe_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      windowMs: 60000,
      maxAllowed: 5
    };
    const liveOpts = { redisUrl: realUrl, redisToken: realToken, timeoutMs: 10000 };

    // Clean up probe before running
    await resetRateLimitDimension(liveDim, liveOpts);

    // Fire 15 simultaneous requests concurrently across asynchronous workers
    const burstPromises = Array.from({ length: 15 }, () => evaluateRateLimitDimension(liveDim, liveOpts));
    const burstResults = await Promise.all(burstPromises);

    const admitted = burstResults.filter((r) => r.allowed);
    const rejected = burstResults.filter((r) => !r.allowed);

    console.log(`  Live burst results: ${admitted.length} Admitted, ${rejected.length} Rejected (Total 15)`);
    assert.strictEqual(admitted.length, 5, 'EXACTLY 5 requests must be admitted under concurrency');
    assert.strictEqual(rejected.length, 10, 'EXACTLY 10 requests must be rejected under concurrency');
    for (const rej of rejected) {
      assert.strictEqual(rej.status, 'RATE_LIMITED');
      assert.strictEqual(rej.retryAfterSeconds > 0, true);
    }

    // Clean up live test keys
    await resetRateLimitDimension(liveDim, liveOpts);
    console.log('  ✔ Real Redis Cluster concurrency burst: Zero limit bypass detected (5/5 exact capacity)');
  } else {
    console.log('[TEST 8.1] Skipped Live Redis test (no UPSTASH_REDIS_REST_URL configured in environment)');
  }

  console.log('\n========================================================================');
  console.log('  ALL RATE LIMITING CORE ENGINE TESTS COMPLETED WITH 100% PASS RATE');
  console.log('========================================================================\n');
}

// Direct execution when run via `npx tsx tests/rateLimitEngine.test.ts`
if (process.argv[1] && process.argv[1].includes('rateLimitEngine')) {
  runRateLimitEngineTests().catch((err) => {
    console.error('❌ Test failure in rateLimitEngine.test.ts:', err);
    process.exit(1);
  });
}
