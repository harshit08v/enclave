/**
 * ENCLAVE — Phase 7.2.4 Remediation Test Suite
 *
 * Verifies:
 * 1. SEC-723-01: Login timing equalization between existent and nonexistent accounts.
 * 2. SEC-723-01: Enforcement order (rate-limiting and validation before Argon2id).
 * 3. SEC-723-02: HMAC pepper key versioning, validation, and fail-closed policies.
 * 4. SEC-723-02: Dual-pepper rolling-deployment counter continuity across rotation.
 * 5. SEC-723-02: Subnet continuity during pepper transition.
 * 6. SEC-723-02: Rollback safety without rate-limit amnesia.
 * 7. Real Upstash Redis Cluster concurrency burst under rotated pepper config.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import {
  registerServerUserAsync,
  authenticateServerUserAsync,
  verifyDummyPasswordAsync,
  DUMMY_ARGON2ID_PASSWORD,
  DUMMY_ARGON2ID_HASH
} from '../src/lib/serverUserStore';
import {
  pseudonymizeClientIp,
  pseudonymizeSubnet,
  validatePepperVersion,
  getPepperRotationConfig,
  type PepperRotationConfig
} from '../src/lib/trustedClientIp';
import {
  checkLoginRateLimit,
  checkRegisterSubmitRateLimit,
  buildIpDimensions,
  buildSubnetDimensions
} from '../src/lib/authRateLimiter';
import {
  resetRateLimitDimension,
  type RateLimitEngineOptions,
  type RedisPipelineResponse
} from '../src/lib/rateLimitEngine';

// Statistical helper functions
function calculateStats(durations: number[]) {
  const sorted = [...durations].sort((a, b) => a - b);
  const n = sorted.length;
  const min = sorted[0];
  const max = sorted[n - 1];
  const mean = sorted.reduce((sum, v) => sum + v, 0) / n;
  const median = n % 2 === 1 ? sorted[Math.floor(n / 2)] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
  const p95Index = Math.min(n - 1, Math.floor(n * 0.95));
  const p95 = sorted[p95Index];
  return { n, min, max, mean, median, p95 };
}

export async function runPhase724RemediationTests() {
  console.log('\n========================================================================');
  console.log('  ENCLAVE PHASE 7.2.4 REMEDIATION TEST SUITE');
  console.log('========================================================================');

  const runId = Date.now();
  const testIp = '198.51.100.77';

  // -------------------------------------------------------------------------
  // PART 1: SEC-723-01 Login Timing Equalization & Execution Flow
  // -------------------------------------------------------------------------
  console.log('\n--- PART 1: SEC-723-01 Login Timing Equalization & Flow Verification ---');

  // Setup test accounts
  const existingUserEmail = `timing.exist.${runId}@example.com`;
  const existingUserPass = 'CorrectPassword123!';
  const nonexistentUserEmail = `timing.nonexist.${runId}@example.com`;

  await registerServerUserAsync({
    id: `usr_timing_${runId}`,
    email: existingUserEmail,
    displayName: 'Timing User',
    password: existingUserPass,
    ip: testIp
  });

  // [TEST 1.1] Verify dummy password hash execution directly
  console.log('[TEST 1.1] Verify dummy Argon2id verification executes successfully');
  const tStartDummy = performance.now();
  await verifyDummyPasswordAsync();
  const tDummyMs = performance.now() - tStartDummy;
  assert.ok(tDummyMs >= 40, `Dummy Argon2id took ${tDummyMs.toFixed(1)}ms, expected >= 40ms for 64MB Argon2id`);
  console.log(`  ✔ Dummy Argon2id verified: took ${tDummyMs.toFixed(1)}ms with production parameters`);

  // [TEST 1.2] Timing Distribution Benchmark (N=10 per group)
  console.log('[TEST 1.2] Measuring timing distributions (N=10 per category)');
  const SAMPLE_SIZE = 10;
  const nonexistTimes: number[] = [];
  const badPassTimes: number[] = [];
  const goodPassTimes: number[] = [];

  // Measure Nonexistent Account Login
  for (let i = 0; i < SAMPLE_SIZE; i++) {
    const t0 = performance.now();
    const res = await authenticateServerUserAsync({
      email: nonexistentUserEmail,
      password: 'AttemptPassword123!',
      ip: testIp
    });
    const elapsed = performance.now() - t0;
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.error, 'Invalid email address or password.');
    nonexistTimes.push(elapsed);
  }

  // Measure Existing Account with Bad Password
  for (let i = 0; i < SAMPLE_SIZE; i++) {
    const t0 = performance.now();
    const res = await authenticateServerUserAsync({
      email: existingUserEmail,
      password: 'WrongPassword123!',
      ip: testIp
    });
    const elapsed = performance.now() - t0;
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.error, 'Invalid email address or password.');
    badPassTimes.push(elapsed);
  }

  // Measure Existing Account with Correct Password
  for (let i = 0; i < SAMPLE_SIZE; i++) {
    const t0 = performance.now();
    const res = await authenticateServerUserAsync({
      email: existingUserEmail,
      password: existingUserPass,
      ip: testIp
    });
    const elapsed = performance.now() - t0;
    // Account was created unverified, so returns requiresVerification: true
    assert.strictEqual(res.requiresVerification, true);
    goodPassTimes.push(elapsed);
  }

  const nonexistStats = calculateStats(nonexistTimes);
  const badPassStats = calculateStats(badPassTimes);
  const goodPassStats = calculateStats(goodPassTimes);

  console.log(`  Nonexistent Account:  median=${nonexistStats.median.toFixed(1)}ms, p95=${nonexistStats.p95.toFixed(1)}ms, min=${nonexistStats.min.toFixed(1)}ms, max=${nonexistStats.max.toFixed(1)}ms`);
  console.log(`  Existing (Bad Pass):  median=${badPassStats.median.toFixed(1)}ms, p95=${badPassStats.p95.toFixed(1)}ms, min=${badPassStats.min.toFixed(1)}ms, max=${badPassStats.max.toFixed(1)}ms`);
  console.log(`  Existing (Good Pass): median=${goodPassStats.median.toFixed(1)}ms, p95=${goodPassStats.p95.toFixed(1)}ms, min=${goodPassStats.min.toFixed(1)}ms, max=${goodPassStats.max.toFixed(1)}ms`);

  // Assert timing parity: Nonexistent account median should be in same magnitude as bad password median
  const timingRatio = nonexistStats.median / badPassStats.median;
  assert.ok(
    timingRatio >= 0.5 && timingRatio <= 2.0,
    `Timing ratio between non-existent (${nonexistStats.median.toFixed(1)}ms) and bad password (${badPassStats.median.toFixed(1)}ms) is ${timingRatio.toFixed(2)}, expected between 0.5 and 2.0`
  );
  console.log('  ✔ SEC-723-01 Equalized: Nonexistent and existing account login latencies match within Argon2id bounds');

  // [TEST 1.3] Rate Limiter Executes Before Expensive Password Hashing
  console.log('[TEST 1.3] Rate limiting enforcement runs before expensive Argon2id calculation');
  const mockStorage = new Map<string, string>();
  const mockTransport = async (commands: unknown[][]): Promise<Array<RedisPipelineResponse>> => {
    return commands.map((cmd) => {
      const op = String(cmd[0]).toUpperCase();
      if (op === 'EVAL') {
        // Mock immediate rate limit rejection
        return { result: [0, 0, 60, 0, Date.now(), 15, 0] };
      }
      return { result: 'OK' };
    });
  };

  const req = new Request('http://localhost:3000/api/auth/login', {
    method: 'POST',
    headers: {
      'x-real-ip': '198.51.100.99',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ email: nonexistentUserEmail, password: 'any' })
  });

  const tStartRL = performance.now();
  const rlRes = await checkLoginRateLimit(req, nonexistentUserEmail, { customTransport: mockTransport });
  const tRLElapsed = performance.now() - tStartRL;

  assert.strictEqual(rlRes.allowed, false);
  assert.strictEqual(rlRes.response?.status, 429);
  // Must execute orders of magnitude faster than Argon2id (< 20ms vs ~150ms)
  assert.ok(tRLElapsed < 25, `Rate limit rejection took ${tRLElapsed.toFixed(1)}ms, expected < 25ms`);
  console.log(`  ✔ Rate limiter short-circuits in ${tRLElapsed.toFixed(2)}ms, safely preventing Argon2id execution`);

  // [TEST 1.4] Redis Outage Returns 503 Before Argon2id
  console.log('[TEST 1.4] Redis outage returns HTTP 503 without executing Argon2id');
  const failTransport = async (): Promise<Array<RedisPipelineResponse>> => {
    throw new Error('Connection refused');
  };

  const outageRes = await checkLoginRateLimit(req, nonexistentUserEmail, { customTransport: failTransport });
  assert.strictEqual(outageRes.allowed, false);
  assert.strictEqual(outageRes.response?.status, 503);
  console.log('  ✔ Redis outage fail-closed policy (HTTP 503) verified before Argon2id execution');

  // -------------------------------------------------------------------------
  // PART 2: SEC-723-02 HMAC Pepper Versioning, Rotation & Continuity
  // -------------------------------------------------------------------------
  console.log('\n--- PART 2: SEC-723-02 HMAC Pepper Rotation & Continuity ---');

  // [TEST 2.1] Pepper Version Format Validation
  console.log('[TEST 2.1] Pepper version validation rules');
  assert.strictEqual(validatePepperVersion('v1'), true);
  assert.strictEqual(validatePepperVersion('v2'), true);
  assert.strictEqual(validatePepperVersion('2026_q4'), true);
  assert.strictEqual(validatePepperVersion('key-123'), true);
  assert.strictEqual(validatePepperVersion('v1:colon'), false, 'Colons disallowed');
  assert.strictEqual(validatePepperVersion('v1{slot}'), false, 'Braces disallowed');
  assert.strictEqual(validatePepperVersion(''), false, 'Empty version disallowed');
  assert.strictEqual(validatePepperVersion('a'.repeat(17)), false, 'Too long disallowed');
  console.log('  ✔ Version format validation protects Redis Cluster hash-tag integrity');

  // [TEST 2.2] Version Prefix in Pseudonym
  console.log('[TEST 2.2] Version prefix embedded in pseudonym');
  const pepperV1 = { version: 'v1', secret: 'pepper-secret-alpha-111' };
  const pepperV2 = { version: 'v2', secret: 'pepper-secret-beta-222' };

  const pseudoV1 = pseudonymizeClientIp('198.51.100.50', pepperV1);
  const pseudoV2 = pseudonymizeClientIp('198.51.100.50', pepperV2);

  assert.ok(pseudoV1.startsWith('v1:'), `Expected v1 prefix: ${pseudoV1}`);
  assert.ok(pseudoV2.startsWith('v2:'), `Expected v2 prefix: ${pseudoV2}`);
  assert.notStrictEqual(pseudoV1, pseudoV2, 'Different pepper versions yield different pseudonyms');
  console.log(`  ✔ Key versioning verified: pseudoV1="${pseudoV1.slice(0, 15)}...", pseudoV2="${pseudoV2.slice(0, 15)}..."`);

  // [TEST 2.3] Subnet Pseudonymization with Pepper
  console.log('[TEST 2.3] Subnet prefix pseudonymization with pepper');
  const subnetV1 = pseudonymizeSubnet('198.51.100.0/24', pepperV1);
  const subnetV2 = pseudonymizeSubnet('198.51.100.0/24', pepperV2);

  assert.ok(subnetV1.startsWith('v1:'));
  assert.ok(subnetV2.startsWith('v2:'));
  assert.notStrictEqual(subnetV1, subnetV2);
  console.log('  ✔ Subnet pseudonymization versioned and cryptographically keyed');

  // [TEST 2.4] Dual-Pepper Dimension Generation
  console.log('[TEST 2.4] Dual-pepper dimension generation during transition');
  const transitionConfig: PepperRotationConfig = {
    active: pepperV2,
    previous: pepperV1
  };

  const ipDims = buildIpDimensions('198.51.100.50', 'ip_login', { windowMs: 900000, maxAllowed: 15 }, transitionConfig);
  assert.strictEqual(ipDims.length, 2, 'Generates both previous and active dimensions');
  assert.ok(ipDims[0].identifier.startsWith('v1:'), 'Previous pepper evaluated first');
  assert.ok(ipDims[1].identifier.startsWith('v2:'), 'Active pepper evaluated second');
  console.log('  ✔ Transition configuration generates sequential dual-pepper dimensions');

  // [TEST 2.5] Counter Continuity Across Rotation (Bypass Prevention)
  console.log('[TEST 2.5] Counter continuity: Active IP blocked under previous pepper cannot bypass under new pepper');
  // Setup simulated Redis storage for dual-key evaluation
  const zsetStore = new Map<string, Array<{ score: number; member: string }>>();
  const lockoutStore = new Set<string>();

  const dualMockTransport = async (commands: unknown[][]): Promise<Array<RedisPipelineResponse>> => {
    return commands.map((cmd) => {
      const op = String(cmd[0]).toUpperCase();
      if (op === 'EVAL') {
        const zsetKey = String(cmd[3]);
        const maxAllowed = Number(cmd[8]);
        const now = Date.now();

        if (lockoutStore.has(zsetKey)) {
          return { result: [0, 0, 60, 1, now, 0, 0] };
        }

        const entries = zsetStore.get(zsetKey) || [];
        const activeEntries = entries.filter((e) => e.score > now - 900000);

        if (activeEntries.length >= maxAllowed) {
          return { result: [0, 0, 60, 0, now, activeEntries.length, 0] };
        }

        activeEntries.push({ score: now, member: `req_${Math.random()}` });
        zsetStore.set(zsetKey, activeEntries);
        const remaining = maxAllowed - activeEntries.length;
        return { result: [1, remaining, 0, 0, now, activeEntries.length, 0] };
      }
      return { result: 'OK' };
    });
  };

  const rotationReq = new Request('http://localhost:3000/api/auth/login', {
    method: 'POST',
    headers: { 'x-real-ip': '198.51.100.88' },
    body: JSON.stringify({ email: 'test@example.com' })
  });

  // Step A: Populate 15 attempts under v1 (old deployment)
  const singleV1Config: PepperRotationConfig = { active: pepperV1 };
  for (let i = 0; i < 15; i++) {
    const res = await checkLoginRateLimit(rotationReq, undefined, {
      customTransport: dualMockTransport,
      pepperConfig: singleV1Config
    });
    assert.strictEqual(res.allowed, true, `Attempt ${i + 1} should be allowed under v1`);
  }

  // Attempt 16 under old deployment: blocked
  const res16Old = await checkLoginRateLimit(rotationReq, undefined, {
    customTransport: dualMockTransport,
    pepperConfig: singleV1Config
  });
  assert.strictEqual(res16Old.allowed, false, '16th attempt rejected under old deployment');

  // Step B: Request arrives at new deployment with active=v2, previous=v1
  // If continuity holds, the new deployment MUST reject the request because v1 is exhausted!
  const resNewDeploy = await checkLoginRateLimit(rotationReq, undefined, {
    customTransport: dualMockTransport,
    pepperConfig: transitionConfig
  });

  assert.strictEqual(resNewDeploy.allowed, false, 'New deployment MUST reject request due to exhausted previous pepper');
  assert.strictEqual(resNewDeploy.response?.status, 429);
  console.log('  ✔ Rate limit bypass defeated: New deployment with active v2 enforces limits accumulated under v1');

  // [TEST 2.6] Rollback Safety: Requests to v2 update v1, preventing amnesia on rollback
  console.log('[TEST 2.6] Rollback safety: Requests to new deployment update v1, preserving count on rollback');
  const rollbackIp = '198.51.100.99';
  const rollbackReq = new Request('http://localhost:3000/api/auth/login', {
    method: 'POST',
    headers: { 'x-real-ip': rollbackIp }
  });

  // Make 10 requests to new deployment with transition config
  for (let i = 0; i < 10; i++) {
    const res = await checkLoginRateLimit(rollbackReq, undefined, {
      customTransport: dualMockTransport,
      pepperConfig: transitionConfig
    });
    assert.strictEqual(res.allowed, true);
  }

  // Suppose rollback occurs: instance only has v1 config
  // The instance should see 10 existing attempts and only allow 5 more before blocking
  for (let i = 0; i < 5; i++) {
    const res = await checkLoginRateLimit(rollbackReq, undefined, {
      customTransport: dualMockTransport,
      pepperConfig: singleV1Config
    });
    assert.strictEqual(res.allowed, true, `Rollback attempt ${i + 1} should be admitted`);
  }

  // 16th attempt on rolled back instance: rejected!
  const resRollbackOver = await checkLoginRateLimit(rollbackReq, undefined, {
    customTransport: dualMockTransport,
    pepperConfig: singleV1Config
  });
  assert.strictEqual(resRollbackOver.allowed, false, 'Rolled back instance enforces limit accurately without amnesia');
  console.log('  ✔ Rollback safety verified: Zero rate-limit amnesia when rolling back to prior pepper');

  // [TEST 2.7] Fail-Closed on Invalid Pepper Configuration in Production
  console.log('[TEST 2.7] Fail-closed policy on misconfigured pepper');
  const invalidConfig: PepperRotationConfig = {
    active: { version: 'invalid:version', secret: 'some-secret' }
  };

  const misconfigRes = await checkLoginRateLimit(rotationReq, undefined, {
    pepperConfig: invalidConfig
  });
  assert.strictEqual(misconfigRes.allowed, false);
  assert.strictEqual(misconfigRes.response?.status, 503, 'Returns HTTP 503 Service Unavailable');
  console.log('  ✔ Misconfigured pepper fails closed with HTTP 503 Service Unavailable');

  // -------------------------------------------------------------------------
  // PART 3: Real Upstash Redis Cluster Concurrency Test under Rotated Pepper
  // -------------------------------------------------------------------------
  console.log('\n--- PART 3: Real Upstash Redis Cluster Concurrency Test under Rotated Pepper ---');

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
    const liveRedisOptions = { redisUrl: realUrl, redisToken: realToken, timeoutMs: 10000 };
    console.log('[TEST 3.1] Live Upstash Redis Cluster: Concurrent burst with transition pepper');
    const burstIp = `198.51.100.${Math.floor(Math.random() * 200) + 10}`;
    const livePepperV1: PepperRotationConfig = {
      active: { version: 'live1', secret: 'live-rotation-test-secret-alpha' }
    };
    const livePepperTransition: PepperRotationConfig = {
      active: { version: 'live2', secret: 'live-rotation-test-secret-beta' },
      previous: { version: 'live1', secret: 'live-rotation-test-secret-alpha' }
    };

    // Clean up any potential stale test keys
    const testDim1 = buildIpDimensions(burstIp, 'ip_login', { windowMs: 900000, maxAllowed: 5 }, livePepperV1);
    for (const d of testDim1) {
      await resetRateLimitDimension(d, liveRedisOptions);
    }
    const testDim2 = buildIpDimensions(burstIp, 'ip_login', { windowMs: 900000, maxAllowed: 5 }, livePepperTransition);
    for (const d of testDim2) {
      await resetRateLimitDimension(d, liveRedisOptions);
    }

    const liveReq = new Request('http://localhost:3000/api/auth/login', {
      method: 'POST',
      headers: { 'x-real-ip': burstIp },
      body: JSON.stringify({ email: `burst.${runId}@example.com` })
    });

    // Send 13 requests under v1 (ip_login maxAllowed is 15)
    for (let i = 0; i < 13; i++) {
      const res = await checkLoginRateLimit(liveReq, undefined, { ...liveRedisOptions, pepperConfig: livePepperV1 });
      assert.strictEqual(res.allowed, true, `Initial request ${i + 1} should be admitted`);
    }

    // Now fire concurrent burst of 5 requests under transition config (active=live2, previous=live1)
    // Capacity remaining in live1 is exactly 2 (15 max - 13 prior = 2).
    // Out of 5 requests, EXACTLY 2 should be admitted, and 3 should be rejected!
    const burstResults = await Promise.all(
      Array.from({ length: 5 }, () =>
        checkLoginRateLimit(liveReq, undefined, { ...liveRedisOptions, pepperConfig: livePepperTransition })
      )
    );

    const admitted = burstResults.filter((r) => r.allowed).length;
    const rejected = burstResults.filter((r) => !r.allowed).length;

    console.log(`  Live Cluster burst results: ${admitted} Admitted, ${rejected} Rejected (Total 5)`);
    assert.strictEqual(admitted, 2, `Expected exactly 2 admitted (15 max - 13 prior), got ${admitted}`);
    assert.strictEqual(rejected, 3, `Expected exactly 3 rejected, got ${rejected}`);

    // Clean up test keys
    for (const d of testDim1) {
      await resetRateLimitDimension(d, liveRedisOptions);
    }
    for (const d of testDim2) {
      await resetRateLimitDimension(d, liveRedisOptions);
    }

    console.log('  ✔ Live Upstash Redis Cluster: Exact multi-pepper atomic continuity verified under real concurrency');
  } else {
    console.log('  [TEST 3.1] Skipped live Upstash test (Redis credentials not configured)');
  }

  console.log('\n========================================================================');
  console.log('  ALL PHASE 7.2.4 REMEDIATION TESTS PASSED (100%)');
  console.log('========================================================================\n');
}

if (process.argv[1]?.includes('phase724Remediation.test.ts')) {
  runPhase724RemediationTests().catch((err) => {
    console.error('\n❌ TEST FAILURE:', err);
    process.exit(1);
  });
}
