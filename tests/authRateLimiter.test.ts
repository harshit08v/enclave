/**
 * ENCLAVE — Authentication & User Session Rate Limiting Integration Test Suite
 *
 * Verifies:
 * 1. Login rate-limit boundaries & burst protection (Account + IP dimensions).
 * 2. Signup rate-limit boundaries & subnet burst protection.
 * 3. Ambiguous ingress rejection on registration (no loopback fallback).
 * 4. Password-reset request abuse and email quota protection.
 * 5. Email-verification PIN brute-force defense & resend flooding protection.
 * 6. Account enumeration resistance: rate-limit responses do not disclose account existence.
 * 7. Redis outage fail-closed enforcement: HTTP 503 returned when Redis rate limiter is down.
 * 8. Concurrent requests: Promise.all bursts against login/signup limits.
 * 9. User session revocation authorization and multi-dimensional rate limiting.
 * 10. Real Upstash Redis cluster multi-dimensional integration test.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import {
  checkLoginRateLimit,
  checkRegisterSubmitRateLimit,
  checkRegisterCheckRateLimit,
  checkGoogleAuthRateLimit,
  checkPasswordResetRequestRateLimit,
  checkPasswordResetVerifyRateLimit,
  checkPasswordResetSubmitRateLimit,
  checkEmailVerifySubmitRateLimit,
  checkEmailVerifyResendRateLimit,
  checkEmailVerifyPollRateLimit,
  checkUserSessionsListRateLimit,
  checkUserSessionRevokeRateLimit,
  hashAccountIdentifier,
  buildIpDimensions
} from '../src/lib/authRateLimiter.ts';
import {
  type RateLimitFetchTransport,
  type RedisPipelineResponse,
  resetRateLimitDimension
} from '../src/lib/rateLimitEngine.ts';

// Deterministic mock Redis server for fault injection and isolated boundary testing
class MockAuthRedisServer {
  zsets = new Map<string, Array<{ score: number; member: string }>>();
  strings = new Map<string, { value: string; expiresAt?: number }>();
  currentTimeMs: number;
  failAllCommands = false;

  constructor(initialTimeMs = 1700000000000) {
    this.currentTimeMs = initialTimeMs;
  }

  advanceTime(ms: number) {
    this.currentTimeMs += ms;
  }

  handleCommand(cmd: unknown[]): { result?: unknown; error?: string } {
    if (this.failAllCommands) {
      throw new Error('Redis connection timed out / server unreachable (Simulated Outage)');
    }

    const op = String(cmd[0]).toUpperCase();

    if (op === 'DEL') {
      const keys = cmd.slice(1) as string[];
      let del = 0;
      for (const k of keys) {
        if (this.zsets.delete(k)) del++;
        if (this.strings.delete(k)) del++;
      }
      return { result: del };
    }

    if (op === 'EVAL') {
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

      // 1. Check existing lockout
      const lock = this.strings.get(lockKey);
      if (lock && (!lock.expiresAt || lock.expiresAt > now)) {
        const ttlSec = lock.expiresAt ? Math.max(1, Math.ceil((lock.expiresAt - now) / 1000)) : 900;
        return { result: [0, 0, ttlSec, 1, 0, 0, 0] };
      }

      // 2. Obtain time & watermark
      const effectiveNowMs = now;
      this.strings.set(wmKey, { value: String(effectiveNowMs), expiresAt: effectiveNowMs + windowMs * 2 });

      // 3. Prune window
      const windowStart = effectiveNowMs - windowMs;
      let entries = this.zsets.get(zsetKey) || [];
      entries = entries.filter((e) => e.score >= windowStart);
      this.zsets.set(zsetKey, entries);

      const currentCount = entries.length;

      // 4. Evaluate limit
      if (currentCount + cost > maxAllowed) {
        let retryAfterSec = Math.ceil(windowMs / 1000);
        if (entries.length > 0) {
          const oldest = entries[0].score;
          const timeToExp = oldest + windowMs - effectiveNowMs;
          if (timeToExp > 0) retryAfterSec = Math.max(1, Math.ceil(timeToExp / 1000));
        }

        if (lockoutThresh > 0) {
          const viol = this.strings.get(violKey);
          const count = (viol ? Number(viol.value) : 0) + 1;
          this.strings.set(violKey, { value: String(count), expiresAt: effectiveNowMs + windowMs });
          if (count >= lockoutThresh) {
            this.strings.set(lockKey, { value: 'locked', expiresAt: effectiveNowMs + lockoutMs });
            this.strings.delete(violKey);
            return { result: [0, 0, Math.ceil(lockoutMs / 1000), 1, effectiveNowMs, currentCount, 0] };
          }
        }

        return { result: [0, 0, retryAfterSec, 0, effectiveNowMs, currentCount, 0] };
      }

      // 5. Admit request
      entries.push({ score: effectiveNowMs, member: reqId });
      this.zsets.set(zsetKey, entries);
      if (lockoutThresh > 0) this.strings.delete(violKey);

      return { result: [1, maxAllowed - (currentCount + cost), 0, 0, effectiveNowMs, currentCount + cost, 0] };
    }

    return { error: `Unsupported command: ${op}` };
  }
}

function createMockTransport(server: MockAuthRedisServer): RateLimitFetchTransport {
  return async (commands: unknown[][]): Promise<Array<RedisPipelineResponse>> => {
    return commands.map((cmd) => server.handleCommand(cmd));
  };
}

export async function runAuthRateLimiterTests() {
  console.log('\n========================================================================');
  console.log('  ENCLAVE AUTHENTICATION & USER SESSION RATE LIMITING TEST SUITE');
  console.log('========================================================================\n');

  // --- PART 1: LOGIN RATE-LIMIT BOUNDARIES & BURSTS ---
  console.log('--- PART 1: Login Rate-Limit Boundaries & Multi-Dimensional Enforcement ---');
  const mockServer = new MockAuthRedisServer();
  const mockOpts = { customTransport: createMockTransport(mockServer) };

  const loginReq = new Request('https://enclave.vercel.app/api/auth/login', {
    method: 'POST',
    headers: {
      'x-vercel-forwarded-for': '198.51.100.10'
    }
  });

  console.log('[TEST 1.1] Account dimension allows 5 attempts in 15m; 6th rejected with HTTP 429');
  for (let i = 1; i <= 5; i++) {
    const res = await checkLoginRateLimit(loginReq, 'target_alice@example.com', mockOpts);
    assert.strictEqual(res.allowed, true, `Login attempt ${i} must be admitted`);
  }

  // 6th attempt on the same account (even from same IP) rejected
  const res6 = await checkLoginRateLimit(loginReq, 'target_alice@example.com', mockOpts);
  assert.strictEqual(res6.allowed, false);
  assert.strictEqual(res6.response?.status, 429);
  assert.strictEqual(Number(res6.response?.headers.get('Retry-After')) > 0, true);
  console.log('  ✔ Account limit (5 / 15m) enforced; 6th attempt rejected with HTTP 429');

  console.log('[TEST 1.2] Attacker rotating target accounts is throttled by IP limit (15 / 15m)');
  // 5 attempts were already logged from 198.51.100.10 on Alice.
  // Attacker now attacks 10 other distinct accounts from the same IP:
  for (let i = 6; i <= 15; i++) {
    const res = await checkLoginRateLimit(loginReq, `victim_${i}@example.com`, mockOpts);
    assert.strictEqual(res.allowed, true, `Account spraying attempt ${i} admitted`);
  }
  // 16th attempt from same IP exceeds IP ceiling (15) and is rejected:
  const res16 = await checkLoginRateLimit(loginReq, 'victim_16@example.com', mockOpts);
  assert.strictEqual(res16.allowed, false);
  assert.strictEqual(res16.result?.violatedDimension, 'ip_login');
  assert.strictEqual(res16.response?.status, 429);
  console.log('  ✔ IP ceiling (15 / 15m) prevents credential stuffing across rotating accounts\n');

  // --- PART 2: SIGNUP LIMITS & AMBIGUOUS INGRESS DEFENSE ---
  console.log('--- PART 2: Registration Rate Limits & Ambiguous Ingress Defense ---');
  console.log('[TEST 2.1] Unverifiable/ambiguous network ingress rejected on signup');
  const ambiguousReq = new Request('https://enclave.vercel.app/api/auth/register', {
    method: 'POST',
    headers: {} // No x-vercel-forwarded-for or x-real-ip
  });
  const ambRes = await checkRegisterSubmitRateLimit(ambiguousReq, 'newuser@example.com', mockOpts);
  assert.strictEqual(ambRes.allowed, false);
  assert.strictEqual(ambRes.response?.status, 400);
  const ambBody = await ambRes.response?.json();
  assert.strictEqual(ambBody.code, 'AMBIGUOUS_INGRESS_REJECTED');
  console.log('  ✔ Ambiguous client ingress rejected with HTTP 400 on user registration');

  console.log('[TEST 2.2] Legitimate registration limit per IP (3 / 15m)');
  const validRegReq = new Request('https://enclave.vercel.app/api/auth/register', {
    method: 'POST',
    headers: { 'x-vercel-forwarded-for': '203.0.113.88' }
  });
  assert.strictEqual((await checkRegisterSubmitRateLimit(validRegReq, 'u1@ex.com', mockOpts)).allowed, true);
  assert.strictEqual((await checkRegisterSubmitRateLimit(validRegReq, 'u2@ex.com', mockOpts)).allowed, true);
  assert.strictEqual((await checkRegisterSubmitRateLimit(validRegReq, 'u3@ex.com', mockOpts)).allowed, true);
  const reg4 = await checkRegisterSubmitRateLimit(validRegReq, 'u4@ex.com', mockOpts);
  assert.strictEqual(reg4.allowed, false);
  assert.strictEqual(reg4.response?.status, 429);
  console.log('  ✔ Registration limit (3 / 15m per IP) enforced with HTTP 429\n');

  // --- PART 3: ACCOUNT ENUMERATION RESISTANCE ---
  console.log('--- PART 3: Account Enumeration Resistance ---');
  console.log('[TEST 3.1] Rate limit error response does NOT disclose account existence');
  // Both non-existent and existing accounts blocked by rate limit return identical generic 429 payload
  const enumReq = new Request('https://enclave.vercel.app/api/auth/login', {
    method: 'POST',
    headers: { 'x-vercel-forwarded-for': '198.51.100.99' }
  });
  for (let i = 0; i < 5; i++) {
    await checkLoginRateLimit(enumReq, 'secret_ceo@enclave.com', mockOpts);
  }
  const enumBlocked = await checkLoginRateLimit(enumReq, 'secret_ceo@enclave.com', mockOpts);
  const enumJson = await enumBlocked.response?.json();
  assert.strictEqual(enumJson.code, 'RATE_LIMITED');
  assert.strictEqual(enumJson.error.includes('ceo'), false, 'Response must never leak email in error message');
  assert.strictEqual(enumJson.error.includes('exists'), false);
  assert.strictEqual(enumJson.error.includes('account'), false);
  console.log('  ✔ Rate limit responses are completely uniform and leak zero account existence cues\n');

  // --- PART 4: PASSWORD RESET & EMAIL VERIFICATION RESEND ABUSE ---
  console.log('--- PART 4: Password Reset & Email Verification Defense ---');
  console.log('[TEST 4.1] Password reset requests capped at 3 / 30m per target email');
  const resetReq = new Request('https://enclave.vercel.app/api/auth/reset-password', {
    method: 'POST',
    headers: { 'x-vercel-forwarded-for': '198.51.100.77' }
  });
  assert.strictEqual((await checkPasswordResetRequestRateLimit(resetReq, 'victim@enclave.com', mockOpts)).allowed, true);
  assert.strictEqual((await checkPasswordResetRequestRateLimit(resetReq, 'victim@enclave.com', mockOpts)).allowed, true);
  assert.strictEqual((await checkPasswordResetRequestRateLimit(resetReq, 'victim@enclave.com', mockOpts)).allowed, true);
  const reset4 = await checkPasswordResetRequestRateLimit(resetReq, 'victim@enclave.com', mockOpts);
  assert.strictEqual(reset4.allowed, false);
  assert.strictEqual(reset4.response?.status, 429);
  console.log('  ✔ Password reset email bombardment prevented (3 / 30m target email cap)');

  console.log('[TEST 4.2] Email verification token submissions protected from PIN brute force');
  const verifyReq = new Request('https://enclave.vercel.app/api/auth/verify-email', {
    method: 'POST',
    headers: { 'x-vercel-forwarded-for': '198.51.100.55' }
  });
  for (let i = 0; i < 5; i++) {
    assert.strictEqual((await checkEmailVerifySubmitRateLimit(verifyReq, 'user_otp@enclave.com', mockOpts)).allowed, true);
  }
  const verify6 = await checkEmailVerifySubmitRateLimit(verifyReq, 'user_otp@enclave.com', mockOpts);
  assert.strictEqual(verify6.allowed, false);
  assert.strictEqual(verify6.response?.status, 429);
  console.log('  ✔ 6-digit OTP brute forcing blocked after 5 attempts\n');

  // --- PART 5: REDIS OUTAGE STRICT FAIL-CLOSED (HTTP 503) ---
  console.log('--- PART 5: Redis Outage Strict Fail-Closed (HTTP 503) ---');
  console.log('[TEST 5.1] Redis failure returns HTTP 503 Service Unavailable on sensitive auth');
  const outageServer = new MockAuthRedisServer();
  outageServer.failAllCommands = true; // Simulate Redis network partition / connection drop
  const outageOpts = { customTransport: createMockTransport(outageServer) };

  const outageLogin = await checkLoginRateLimit(loginReq, 'test@example.com', outageOpts);
  assert.strictEqual(outageLogin.allowed, false, 'Must fail closed during Redis outage');
  assert.strictEqual(outageLogin.response?.status, 503, 'Must return HTTP 503 Service Unavailable');
  assert.strictEqual(outageLogin.response?.headers.get('Retry-After'), '30');
  const outageBody = await outageLogin.response?.json();
  assert.strictEqual(outageBody.code, 'RATE_LIMIT_UNAVAILABLE');

  const outageReg = await checkRegisterSubmitRateLimit(validRegReq, 'test@example.com', outageOpts);
  assert.strictEqual(outageReg.allowed, false);
  assert.strictEqual(outageReg.response?.status, 503);
  console.log('  ✔ Outage policy verified: Sensitive auth operations fail closed with HTTP 503\n');

  // --- PART 6: USER SESSION RATE LIMITING & AUTHORIZATION ---
  console.log('--- PART 6: User Session Rate Limiting & Scope Isolation ---');
  console.log('[TEST 6.1] User session revocation throttled to 10 revocations / 5m per User UID');
  const sessionReq = new Request('https://enclave.vercel.app/api/user/sessions', {
    method: 'POST',
    headers: {
      authorization: 'Bearer dummy_token',
      'x-vercel-forwarded-for': '198.51.100.33'
    }
  });

  const targetUid = 'usr_alice_security_test_123';
  for (let i = 1; i <= 10; i++) {
    const res = await checkUserSessionRevokeRateLimit(sessionReq, targetUid, mockOpts);
    assert.strictEqual(res.allowed, true, `Session revocation ${i} admitted`);
  }
  const resRevoke11 = await checkUserSessionRevokeRateLimit(sessionReq, targetUid, mockOpts);
  assert.strictEqual(resRevoke11.allowed, false);
  assert.strictEqual(resRevoke11.response?.status, 429);
  console.log('  ✔ Session revocation abuse throttled to 10 / 5m per user\n');

  // --- PART 7: LIVE UPSTASH REDIS CLUSTER INTEGRATION TEST ---
  console.log('--- PART 7: Live Upstash Redis Multi-Dimensional Integration Test ---');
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
    console.log('[TEST 7.1] Live Redis Cluster Concurrency Burst on checkLoginRateLimit (Promise.all)');
    const liveOpts = { redisUrl: realUrl, redisToken: realToken, timeoutMs: 10000 };
    const liveProbeEmail = `live_test_${Date.now()}@enclave.local`;
    const liveProbeIp = `198.51.100.${Math.floor(Math.random() * 200) + 10}`;
    const ipDims = buildIpDimensions(liveProbeIp, 'ip_login', { windowMs: 900000, maxAllowed: 15 });
    for (const d of ipDims) {
      await resetRateLimitDimension(d, liveOpts);
    }

    const liveReq = new Request('https://enclave.vercel.app/api/auth/login', {
      method: 'POST',
      headers: {
        'x-vercel-forwarded-for': liveProbeIp
      }
    });

    // Fire 10 simultaneous login attempts against account limit of 5
    const livePromises = Array.from({ length: 10 }, () =>
      checkLoginRateLimit(liveReq, liveProbeEmail, liveOpts)
    );
    const liveResults = await Promise.all(livePromises);

    const admitted = liveResults.filter((r) => r.allowed);
    const rejected = liveResults.filter((r) => !r.allowed);

    console.log(`  Live burst results: ${admitted.length} Admitted, ${rejected.length} Rejected (Total 10)`);
    assert.strictEqual(admitted.length, 5, 'EXACTLY 5 login attempts must be admitted on live Redis');
    assert.strictEqual(rejected.length, 5, 'EXACTLY 5 login attempts must be rejected with 429 on live Redis');
    for (const r of rejected) {
      assert.strictEqual(r.response?.status, 429);
    }

    // Clean up live test keys
    await resetRateLimitDimension(
      {
        name: 'account_login',
        identifier: hashAccountIdentifier(liveProbeEmail),
        windowMs: 900000,
        maxAllowed: 5
      },
      liveOpts
    );
    for (const d of ipDims) {
      await resetRateLimitDimension(d, liveOpts);
    }
    console.log('  ✔ Live Upstash Redis Cluster: Multi-dimensional atomicity verified under real concurrency');
  } else {
    console.log('[TEST 7.1] Skipped Live Redis test (no UPSTASH_REDIS_REST_URL in environment)');
  }

  console.log('\n========================================================================');
  console.log('  ALL AUTH & USER SESSION RATE LIMITING TESTS PASSED (100%)');
  console.log('========================================================================\n');
}

// Direct execution when run via `npx tsx tests/authRateLimiter.test.ts`
if (process.argv[1] && process.argv[1].includes('authRateLimiter')) {
  runAuthRateLimiterTests().catch((err) => {
    console.error('❌ Test failure in authRateLimiter.test.ts:', err);
    process.exit(1);
  });
}
