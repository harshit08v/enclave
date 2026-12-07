/**
 * ENCLAVE — Phase 7.2.9 Environment Boundary Enforcement Test Suite
 *
 * Verifies strict separation between Vercel Preview (staging), Production,
 * and local/test runtimes across Redis, Firebase, Brevo, and Canonical URLs.
 *
 * Uses mocked environment variables ONLY — zero calls to Production services.
 */

import assert from 'node:assert';
import {
  getEnclaveDeploymentEnv,
  resolveRedisConfig,
  tryResolveRedisConfig,
  resolveServerFirebaseProjectId,
  resolveClientFirebaseConfig,
  resolveAppBaseUrl,
  resolveEmailDeliveryConfig
} from '../src/lib/envConfig';
import { createDefaultRedisTransport } from '../src/lib/rateLimitEngine';
import { getPepperRotationConfig } from '../src/lib/trustedClientIp';
import {
  getAccountAdminStoreAdapter,
  setAccountAdminStoreAdapter
} from '../src/lib/serverAccountAdminAdapter';
import {
  DistributedRoomStoreAdapter,
  getRoomStoreAdapter,
  setRoomStoreAdapter
} from '../src/lib/serverRoomAdapter';
import { DistributedAccountAdminStoreAdapter } from '../src/lib/serverAccountAdminAdapter';
import { verifyFirebaseIdToken } from '../src/lib/serverAuth';
import { checkLoginRateLimit } from '../src/lib/authRateLimiter';
import {
  getAppBaseUrl,
  isBrevoConfigured,
  sendBrevoEmail
} from '../src/lib/serverEmail';

function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void> | void): Promise<void> {
  const saved: Record<string, string | undefined> = {};
  for (const key of Object.keys(vars)) {
    saved[key] = process.env[key];
    if (vars[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = vars[key];
    }
  }

  return Promise.resolve()
    .then(() => fn())
    .finally(() => {
      for (const key of Object.keys(vars)) {
        if (saved[key] === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = saved[key];
        }
      }
    });
}

export async function runEnvBoundaryTests() {
  console.log('\n========================================================================');
  console.log('  ENCLAVE PHASE 7.2.9 ENVIRONMENT BOUNDARY TEST SUITE');
  console.log('========================================================================');

  const SENTINEL_PROD_REDIS_URL = 'https://sentinel-prod-redis.example.invalid';
  const SENTINEL_PROD_REDIS_TOKEN = 'SECRET_PROD_REDIS_TOKEN_DO_NOT_LEAK';
  const SENTINEL_STAGING_REDIS_URL = 'https://sentinel-staging-redis.example.invalid';
  const SENTINEL_STAGING_REDIS_TOKEN = 'SECRET_STAGING_REDIS_TOKEN_DO_NOT_LEAK';
  const SENTINEL_PROD_BREVO_KEY = 'xkeysib-SECRET-PROD-BREVO-KEY-DO-NOT-LEAK';
  const SENTINEL_STAGING_BREVO_KEY = 'xkeysib-SECRET-STAGING-BREVO-KEY-DO-NOT-LEAK';
  const SENTINEL_PEPPER_SECRET = 'SECRET_PEPPER_KEY_DO_NOT_LEAK_IN_ERRORS';

  // -------------------------------------------------------------------------
  // TEST 1: Preview with valid staging Redis variables selects staging Redis
  // -------------------------------------------------------------------------
  await withEnv(
    {
      VERCEL_ENV: 'preview',
      NEXT_PUBLIC_VERCEL_ENV: 'preview',
      NODE_ENV: 'production',
      ENCLAVE_REDIS_REST_URL: SENTINEL_PROD_REDIS_URL,
      ENCLAVE_REDIS_REST_TOKEN: SENTINEL_PROD_REDIS_TOKEN,
      UPSTASH_REDIS_REST_URL: SENTINEL_PROD_REDIS_URL,
      UPSTASH_REDIS_REST_TOKEN: SENTINEL_PROD_REDIS_TOKEN,
      STAGING_ENCLAVE_REDIS_REST_URL: SENTINEL_STAGING_REDIS_URL,
      STAGING_ENCLAVE_REDIS_REST_TOKEN: SENTINEL_STAGING_REDIS_TOKEN
    },
    async () => {
      assert.strictEqual(getEnclaveDeploymentEnv(), 'preview');
      const resolved = resolveRedisConfig();
      assert.strictEqual(resolved.url, SENTINEL_STAGING_REDIS_URL);
      assert.strictEqual(resolved.token, SENTINEL_STAGING_REDIS_TOKEN);
      assert.strictEqual(resolved.source, 'staging');
      console.log('  ✔ [TEST 1] Preview with valid STAGING_* selects staging Redis, ignoring Prod Redis');
    }
  );

  // -------------------------------------------------------------------------
  // TEST 1b: Explicit Redis credentials cannot bypass Preview environment isolation
  // -------------------------------------------------------------------------
  await withEnv(
    {
      VERCEL_ENV: 'preview',
      NODE_ENV: 'production',
      ENCLAVE_REDIS_REST_URL: SENTINEL_PROD_REDIS_URL,
      ENCLAVE_REDIS_REST_TOKEN: SENTINEL_PROD_REDIS_TOKEN,
      STAGING_ENCLAVE_REDIS_REST_URL: SENTINEL_STAGING_REDIS_URL,
      STAGING_ENCLAVE_REDIS_REST_TOKEN: SENTINEL_STAGING_REDIS_TOKEN
    },
    async () => {
      assert.throws(() => resolveRedisConfig({ redisUrl: SENTINEL_PROD_REDIS_URL, redisToken: SENTINEL_PROD_REDIS_TOKEN }), /not the configured isolated Preview/);
      const explicitStaging = resolveRedisConfig({ redisUrl: SENTINEL_STAGING_REDIS_URL, redisToken: SENTINEL_STAGING_REDIS_TOKEN });
      assert.strictEqual(explicitStaging.source, 'staging');
      const explicitTransport = createDefaultRedisTransport({ redisUrl: SENTINEL_PROD_REDIS_URL, redisToken: SENTINEL_PROD_REDIS_TOKEN });
      await assert.rejects(() => explicitTransport([['PING']]), /not the configured isolated Preview/);
      assert.throws(() => new DistributedRoomStoreAdapter(SENTINEL_PROD_REDIS_URL, SENTINEL_PROD_REDIS_TOKEN), /not the configured isolated Preview/);
      assert.throws(() => new DistributedAccountAdminStoreAdapter(SENTINEL_PROD_REDIS_URL, SENTINEL_PROD_REDIS_TOKEN), /not the configured isolated Preview/);
      console.log('  ✔ [TEST 1b] Explicit Production Redis credentials are rejected in Preview');
    }
  );

  // -------------------------------------------------------------------------
  // TEST 2 & 3: Preview with missing or shared staging Redis fails closed (never Prod / InMemory)
  // -------------------------------------------------------------------------
  await withEnv(
    {
      VERCEL_ENV: 'preview',
      NEXT_PUBLIC_VERCEL_ENV: 'preview',
      NODE_ENV: 'production',
      ENCLAVE_REDIS_REST_URL: SENTINEL_PROD_REDIS_URL,
      ENCLAVE_REDIS_REST_TOKEN: SENTINEL_PROD_REDIS_TOKEN,
      UPSTASH_REDIS_REST_URL: SENTINEL_PROD_REDIS_URL,
      UPSTASH_REDIS_REST_TOKEN: SENTINEL_PROD_REDIS_TOKEN,
      STAGING_ENCLAVE_REDIS_REST_URL: undefined,
      STAGING_ENCLAVE_REDIS_REST_TOKEN: undefined,
      STAGING_UPSTASH_REDIS_REST_URL: undefined,
      STAGING_UPSTASH_REDIS_REST_TOKEN: undefined,
      RATE_LIMIT_PEPPER_ACTIVE_ID: 'staging_v1',
      RATE_LIMIT_PEPPER_ACTIVE_SECRET: SENTINEL_PEPPER_SECRET
    },
    async () => {
      assert.throws(() => resolveRedisConfig(), /ENV_BOUNDARY_ERROR/);
      assert.throws(() => tryResolveRedisConfig(), /ENV_BOUNDARY_ERROR/);

      setAccountAdminStoreAdapter(null);
      assert.throws(() => getAccountAdminStoreAdapter(), /ENV_BOUNDARY_ERROR/);
      setAccountAdminStoreAdapter(null);

      setRoomStoreAdapter(null);
      assert.throws(() => getRoomStoreAdapter(), /ENV_BOUNDARY_ERROR/);
      setRoomStoreAdapter(null);

      const transport = createDefaultRedisTransport();
      let transportErr = '';
      try {
        await transport([['PING']]);
      } catch (e: unknown) {
        transportErr = e instanceof Error ? e.message : String(e);
      }
      assert.ok(transportErr.includes('ENV_BOUNDARY_ERROR'));
      assert.ok(!transportErr.includes(SENTINEL_PROD_REDIS_TOKEN));

      // Verify rate limiter fails closed with HTTP 503 and leaks no secrets
      const req = new Request('https://preview-test.vercel.app/api/auth/login', {
        method: 'POST',
        headers: { 'x-vercel-forwarded-for': '198.51.100.99' }
      });
      const rateRes = await checkLoginRateLimit(req, 'user@example.com');
      assert.strictEqual(rateRes.allowed, false);
      assert.strictEqual(rateRes.response?.status, 503);
      const bodyText = await rateRes.response!.text();
      assert.ok(!bodyText.includes(SENTINEL_PROD_REDIS_TOKEN));
      assert.ok(!bodyText.includes(SENTINEL_PEPPER_SECRET));
      console.log('  ✔ [TEST 2/3] Preview missing staging Redis fails closed (HTTP 503, zero Prod fallback, zero leaks)');
    }
  );

  // Also reject when STAGING_UPSTASH_REDIS_REST_URL copies Production URL
  await withEnv(
    {
      VERCEL_ENV: 'preview',
      UPSTASH_REDIS_REST_URL: SENTINEL_PROD_REDIS_URL,
      UPSTASH_REDIS_REST_TOKEN: SENTINEL_PROD_REDIS_TOKEN,
      STAGING_UPSTASH_REDIS_REST_URL: SENTINEL_PROD_REDIS_URL,
      STAGING_UPSTASH_REDIS_REST_TOKEN: SENTINEL_STAGING_REDIS_TOKEN
    },
    async () => {
      assert.throws(() => resolveRedisConfig(), /matches Production Redis (endpoint|configuration)/);
      console.log('  ✔ [TEST 3b] Preview staging Redis URL identical to Production URL is rejected');
    }
  );

  // -------------------------------------------------------------------------
  // TEST 4: Production continues to resolve its existing Production Redis configuration
  // -------------------------------------------------------------------------
  await withEnv(
    {
      VERCEL_ENV: 'production',
      NEXT_PUBLIC_VERCEL_ENV: 'production',
      NODE_ENV: 'production',
      ENCLAVE_REDIS_REST_URL: SENTINEL_PROD_REDIS_URL,
      ENCLAVE_REDIS_REST_TOKEN: SENTINEL_PROD_REDIS_TOKEN
    },
    async () => {
      assert.strictEqual(getEnclaveDeploymentEnv(), 'production');
      const resolved = resolveRedisConfig();
      assert.strictEqual(resolved.url, SENTINEL_PROD_REDIS_URL);
      assert.strictEqual(resolved.token, SENTINEL_PROD_REDIS_TOKEN);
      assert.strictEqual(resolved.source, 'production');
      const explicit = resolveRedisConfig({ redisUrl: SENTINEL_PROD_REDIS_URL, redisToken: SENTINEL_PROD_REDIS_TOKEN });
      assert.strictEqual(explicit.source, 'explicit');
      console.log('  ✔ [TEST 4] Production resolves its explicit Production Redis configuration cleanly');
    }
  );

  // -------------------------------------------------------------------------
  // TEST 4b: Preview HMAC peppers never fall back to generic Production variables
  // -------------------------------------------------------------------------
  await withEnv(
    {
      VERCEL_ENV: 'preview',
      NODE_ENV: 'production',
      RATE_LIMIT_PEPPER_ACTIVE_ID: 'prod_v1',
      RATE_LIMIT_PEPPER_ACTIVE_SECRET: SENTINEL_PEPPER_SECRET,
      RATE_LIMIT_PEPPER_PREVIOUS_ID: 'prod_old',
      RATE_LIMIT_PEPPER_PREVIOUS_SECRET: 'GENERIC_PREVIOUS_SECRET',
      STAGING_RATE_LIMIT_PEPPER_ACTIVE_ID: undefined,
      STAGING_RATE_LIMIT_PEPPER_ACTIVE_SECRET: undefined,
      STAGING_RATE_LIMIT_PEPPER_PREVIOUS_ID: undefined,
      STAGING_RATE_LIMIT_PEPPER_PREVIOUS_SECRET: undefined
    },
    async () => {
      assert.throws(() => getPepperRotationConfig(), /environment-specific active pepper version ID/);
      assert.throws(
        () => getPepperRotationConfig({ active: { version: 'custom_v1', secret: 'CUSTOM_INJECTED_SECRET' } }),
        /only in local development\/test/
      );
      console.log('  ✔ [TEST 4b-1] Preview refuses generic Production HMAC pepper fallback and custom pepper injection');
    }
  );

  await withEnv(
    {
      VERCEL_ENV: 'preview',
      NODE_ENV: 'production',
      RATE_LIMIT_PEPPER_ACTIVE_ID: 'prod_v1',
      RATE_LIMIT_PEPPER_ACTIVE_SECRET: SENTINEL_PEPPER_SECRET,
      RATE_LIMIT_PEPPER_PREVIOUS_ID: 'prod_old',
      RATE_LIMIT_PEPPER_PREVIOUS_SECRET: 'GENERIC_PREVIOUS_SECRET',
      STAGING_RATE_LIMIT_PEPPER_ACTIVE_ID: 'stage_v1',
      STAGING_RATE_LIMIT_PEPPER_ACTIVE_SECRET: 'STAGING_PEPPER_SECRET_ONLY',
      STAGING_RATE_LIMIT_PEPPER_PREVIOUS_ID: undefined,
      STAGING_RATE_LIMIT_PEPPER_PREVIOUS_SECRET: undefined
    },
    async () => {
      const rotation = getPepperRotationConfig();
      assert.strictEqual(rotation.active.version, 'stage_v1');
      assert.strictEqual(rotation.active.secret, 'STAGING_PEPPER_SECRET_ONLY');
      assert.strictEqual(rotation.previous, undefined);
      console.log('  ✔ [TEST 4b-2] Preview selects staging-only HMAC pepper and ignores generic previous key');
    }
  );

  // -------------------------------------------------------------------------
  // TEST 5 & 6: Preview Firebase rejects missing staging config & never picks enclave-1cd2f
  // -------------------------------------------------------------------------
  await withEnv(
    {
      VERCEL_ENV: 'preview',
      NEXT_PUBLIC_VERCEL_ENV: 'preview',
      NODE_ENV: 'production',
      FIREBASE_PROJECT_ID: 'enclave-1cd2f',
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'enclave-1cd2f',
      NEXT_PUBLIC_FIREBASE_API_KEY: 'prod-api-key',
      NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: 'enclave-1cd2f.firebaseapp.com',
      NEXT_PUBLIC_FIREBASE_APP_ID: '1:123:web:prod',
      STAGING_FIREBASE_PROJECT_ID: undefined,
      NEXT_PUBLIC_STAGING_FIREBASE_PROJECT_ID: undefined,
      NEXT_PUBLIC_STAGING_FIREBASE_API_KEY: undefined
    },
    async () => {
      assert.throws(() => resolveServerFirebaseProjectId(), /ENV_BOUNDARY_ERROR/);
      assert.throws(() => resolveClientFirebaseConfig(), /ENV_BOUNDARY_ERROR/);
      await assert.rejects(() => verifyFirebaseIdToken('invalid.jwt.token'), /ENV_BOUNDARY_ERROR/);
      console.log('  ✔ [TEST 5] Preview missing staging Firebase config fails closed on client and server');
    }
  );

  await withEnv(
    {
      VERCEL_ENV: 'preview',
      NEXT_PUBLIC_VERCEL_ENV: 'preview',
      STAGING_FIREBASE_PROJECT_ID: 'enclave-1cd2f',
      NEXT_PUBLIC_STAGING_FIREBASE_PROJECT_ID: 'enclave-1cd2f',
      NEXT_PUBLIC_STAGING_FIREBASE_API_KEY: 'test-staging-key',
      NEXT_PUBLIC_STAGING_FIREBASE_AUTH_DOMAIN: 'enclave-1cd2f.firebaseapp.com',
      NEXT_PUBLIC_STAGING_FIREBASE_APP_ID: '1:999:web:staging'
    },
    async () => {
      assert.throws(() => resolveServerFirebaseProjectId(), /distinct from Production/);
      assert.throws(() => resolveClientFirebaseConfig(), /cannot target Production/);
      console.log('  ✔ [TEST 6] Preview rejects hardcoded/copied Production enclave-1cd2f project ID');
    }
  );

  // Preview with isolated staging Firebase succeeds
  await withEnv(
    {
      VERCEL_ENV: 'preview',
      NEXT_PUBLIC_VERCEL_ENV: 'preview',
      STAGING_FIREBASE_PROJECT_ID: 'enclave-staging-999',
      NEXT_PUBLIC_STAGING_FIREBASE_PROJECT_ID: 'enclave-staging-999',
      NEXT_PUBLIC_STAGING_FIREBASE_API_KEY: 'staging-key-xyz',
      NEXT_PUBLIC_STAGING_FIREBASE_AUTH_DOMAIN: 'enclave-staging-999.firebaseapp.com',
      NEXT_PUBLIC_STAGING_FIREBASE_APP_ID: '1:999:web:staging'
    },
    async () => {
      assert.strictEqual(resolveServerFirebaseProjectId(), 'enclave-staging-999');
      const clientCfg = resolveClientFirebaseConfig();
      assert.strictEqual(clientCfg.projectId, 'enclave-staging-999');
      assert.strictEqual(clientCfg.authDomain, 'enclave-staging-999.firebaseapp.com');
      console.log('  ✔ [TEST 6b] Preview with isolated STAGING Firebase resolves staging client & server config');
    }
  );

  // -------------------------------------------------------------------------
  // TEST 7: Production Firebase resolution remains explicitly configured
  // -------------------------------------------------------------------------
  await withEnv(
    {
      VERCEL_ENV: 'production',
      NEXT_PUBLIC_VERCEL_ENV: 'production',
      FIREBASE_PROJECT_ID: 'enclave-1cd2f',
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'enclave-1cd2f',
      NEXT_PUBLIC_FIREBASE_API_KEY: 'prod-key',
      NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: 'enclave-1cd2f.firebaseapp.com',
      NEXT_PUBLIC_FIREBASE_APP_ID: '1:123:web:prod'
    },
    async () => {
      assert.strictEqual(resolveServerFirebaseProjectId(), 'enclave-1cd2f');
      assert.strictEqual(resolveClientFirebaseConfig().projectId, 'enclave-1cd2f');
      console.log('  ✔ [TEST 7] Production Firebase resolves explicit Production configuration cleanly');
    }
  );

  // -------------------------------------------------------------------------
  // TEST 8 & 10: Preview email links use Preview origin & reject Production origins
  // -------------------------------------------------------------------------
  await withEnv(
    {
      VERCEL_ENV: 'preview',
      APP_URL: 'https://enclave.vercel.app',
      APP_BASE_URL: 'https://enclave.vercel.app',
      NEXT_PUBLIC_APP_URL: 'https://enclave.vercel.app',
      STAGING_APP_URL: undefined,
      VERCEL_URL: 'enclave-preview-abc123.vercel.app'
    },
    async () => {
      const resolved = getAppBaseUrl();
      assert.strictEqual(resolved, 'https://enclave-preview-abc123.vercel.app');
      assert.ok(!resolved.includes('enclave.vercel.app'));
      console.log('  ✔ [TEST 8] Preview ignores shared APP_URL=enclave.vercel.app and emits Preview origin');
    }
  );

  await withEnv(
    {
      VERCEL_ENV: 'preview',
      STAGING_APP_URL: 'https://enclave.vercel.app',
      VERCEL_URL: undefined
    },
    async () => {
      assert.throws(() => resolveAppBaseUrl(), /Production origin/);
      console.log('  ✔ [TEST 10] Preview explicitly rejects unexpected Production origin (enclave.vercel.app)');
    }
  );

  await withEnv(
    {
      VERCEL_ENV: 'preview',
      STAGING_APP_URL: undefined,
      STAGING_APP_BASE_URL: undefined,
      NEXT_PUBLIC_STAGING_APP_URL: undefined,
      VERCEL_URL: undefined
    },
    async () => {
      assert.throws(
        () => resolveAppBaseUrl(new Request('https://attacker-controlled.example/route')),
        /could not be resolved safely/
      );
      console.log('  ✔ [TEST 10b] Preview refuses untrusted request-origin fallback when deployment URL is missing');
    }
  );

  // -------------------------------------------------------------------------
  // TEST 9 & 11: Preview email cannot use Production Brevo & secrets never leak
  // -------------------------------------------------------------------------
  await withEnv(
    {
      VERCEL_ENV: 'preview',
      BREVO_API_KEY: SENTINEL_PROD_BREVO_KEY,
      STAGING_BREVO_API_KEY: undefined
    },
    async () => {
      assert.strictEqual(isBrevoConfigured(), false);
      const emailCfg = resolveEmailDeliveryConfig();
      assert.strictEqual(emailCfg.enabled, false);

      const sendRes = await sendBrevoEmail({
        to: [{ email: 'test@example.com' }],
        subject: 'Test',
        htmlContent: '<p>Test</p>'
      });
      assert.strictEqual(sendRes.success, false);
      assert.ok(sendRes.error && !sendRes.error.includes(SENTINEL_PROD_BREVO_KEY));
      console.log('  ✔ [TEST 9] Preview refuses Production BREVO_API_KEY and disables outbound email safely');
    }
  );

  await withEnv(
    {
      VERCEL_ENV: 'preview',
      BREVO_API_KEY: SENTINEL_PROD_BREVO_KEY,
      STAGING_BREVO_API_KEY: SENTINEL_PROD_BREVO_KEY
    },
    async () => {
      assert.strictEqual(isBrevoConfigured(), false);
      const emailCfg = resolveEmailDeliveryConfig();
      assert.strictEqual(emailCfg.enabled, false);
      assert.ok(!emailCfg.disabledReason?.includes(SENTINEL_PROD_BREVO_KEY));
      console.log('  ✔ [TEST 11] Preview rejects STAGING_BREVO_API_KEY identical to Production key with zero secret leaks');
    }
  );

  await withEnv(
    {
      VERCEL_ENV: 'preview',
      BREVO_API_KEY: SENTINEL_PROD_BREVO_KEY,
      STAGING_BREVO_API_KEY: SENTINEL_STAGING_BREVO_KEY,
      STAGING_EMAIL_MODE: 'enabled',
      STAGING_EMAIL_RECIPIENT_ALLOWLIST: 'qa-enclave@example.test, tester@example.test'
    },
    async () => {
      const emailCfg = resolveEmailDeliveryConfig();
      assert.strictEqual(emailCfg.enabled, true);
      assert.strictEqual(emailCfg.apiKey, SENTINEL_STAGING_BREVO_KEY);
      assert.deepStrictEqual(emailCfg.allowedRecipients, ['qa-enclave@example.test', 'tester@example.test']);
      console.log('  ✔ [TEST 9b] Preview email requires isolated key, explicit enablement and recipient allowlist');
    }
  );

  await withEnv(
    {
      VERCEL_ENV: 'preview',
      NODE_ENV: 'production',
      STAGING_EMAIL_MODE: 'enabled',
      STAGING_BREVO_API_KEY: SENTINEL_STAGING_BREVO_KEY,
      STAGING_EMAIL_RECIPIENT_ALLOWLIST: 'qa-enclave@example.test'
    },
    async () => {
      const emailCfg = resolveEmailDeliveryConfig();
      assert.strictEqual(emailCfg.enabled, true);
      const sendRes = await sendBrevoEmail({
        to: [{ email: 'real-user@example.com' }],
        subject: 'Must not dispatch',
        htmlContent: '<p>Blocked</p>'
      });
      assert.strictEqual(sendRes.success, false);
      assert.match(sendRes.error || '', /recipient must exactly match the staging allowlist/);
      console.log('  ✔ [TEST 9c] Preview refuses recipients outside the exact staging allowlist');
    }
  );

  await withEnv(
    {
      VERCEL_ENV: 'preview',
      NODE_ENV: 'production',
      STAGING_EMAIL_MODE: 'enabled',
      STAGING_BREVO_API_KEY: SENTINEL_STAGING_BREVO_KEY,
      STAGING_EMAIL_RECIPIENT_ALLOWLIST: undefined
    },
    async () => {
      assert.strictEqual(resolveEmailDeliveryConfig().enabled, false);
      console.log('  ✔ [TEST 9d] Preview email remains disabled without a non-empty recipient allowlist');
    }
  );

  // Unknown deployment marker must never downgrade a production runtime to local.
  await withEnv(
    {
      VERCEL_ENV: 'unexpected-platform-value',
      NEXT_PUBLIC_VERCEL_ENV: undefined,
      NODE_ENV: 'production',
      ENCLAVE_REDIS_REST_URL: SENTINEL_PROD_REDIS_URL,
      ENCLAVE_REDIS_REST_TOKEN: SENTINEL_PROD_REDIS_TOKEN,
      FIREBASE_PROJECT_ID: 'enclave-1cd2f',
      APP_URL: 'https://enclave.vercel.app'
    },
    async () => {
      assert.strictEqual(getEnclaveDeploymentEnv(), 'unknown');
      assert.throws(() => resolveRedisConfig(), /environment is unknown/);
      assert.throws(() => tryResolveRedisConfig(), /environment is unknown/);
      assert.throws(() => resolveServerFirebaseProjectId(), /environment is unknown/);
      assert.throws(() => resolveAppBaseUrl(), /environment is unknown/);
      assert.strictEqual(resolveEmailDeliveryConfig().enabled, false);
      assert.throws(() => getPepperRotationConfig(), /environment is unknown/);
      console.log('  ✔ [TEST 12] Unknown production deployment state fails closed across service resolvers');
    }
  );

  console.log('\n========================================================================');
  console.log('  ALL ENVIRONMENT BOUNDARY TESTS PASSED (100%)');
  console.log('========================================================================\n');
}

if (process.argv[1]?.includes('envBoundary.test.ts')) {
  runEnvBoundaryTests().catch((err) => {
    console.error('\n❌ TEST FAILURE:', err);
    process.exit(1);
  });
}
