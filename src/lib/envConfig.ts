/**
 * ENCLAVE — Strict Environment Boundary & Service Configuration Resolver
 *
 * Enforces hard separation between Vercel Preview (staging), Production,
 * and local development/test runtimes across Redis, Firebase, Brevo, and
 * canonical URL generation.
 *
 * Security Invariants:
 * 1. Never relies solely on `NODE_ENV` to distinguish Preview from Production.
 *    Uses `VERCEL_ENV` / `NEXT_PUBLIC_VERCEL_ENV`.
 * 2. Preview NEVER falls back to Production Redis, Production Firebase (`enclave-1cd2f`),
 *    Production Brevo credentials, or `https://enclave.vercel.app`.
 * 3. Missing or misconfigured Preview credentials fail closed with safe error
 *    messages containing ZERO secret values or tokens.
 * 4. Client-side Firebase resolution uses static `process.env.NEXT_PUBLIC_*` reads
 *    for Next.js bundle inlining without embedding Production secrets as literals.
 */

export type EnclaveDeploymentEnv = 'production' | 'preview' | 'local' | 'unknown';

export interface ResolvedRedisConfig {
  url: string;
  token: string;
  env: EnclaveDeploymentEnv;
  source: 'staging' | 'production' | 'explicit';
}

export interface ClientFirebaseConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  storageBucket: string;
  messagingSenderId: string;
  appId: string;
  measurementId?: string;
}

export interface ResolvedEmailDeliveryConfig {
  enabled: boolean;
  env: EnclaveDeploymentEnv;
  apiKey?: string;
  senderEmail: string;
  senderName: string;
  disabledReason?: string;
  /** Exact normalized recipient addresses permitted for Preview dispatch. */
  allowedRecipients?: string[];
}

const PRODUCTION_FIREBASE_PROJECT_ID = 'enclave-1cd2f';
const PRODUCTION_FIREBASE_AUTH_DOMAIN = 'enclave-1cd2f.firebaseapp.com';
const PRODUCTION_CANONICAL_HOSTNAMES = new Set([
  'enclave.vercel.app',
  'enclave-rust.vercel.app',
  'enclave-trakson.vercel.app'
]);

/**
 * Determines the authoritative deployment environment across server and client.
 */
export function getEnclaveDeploymentEnv(): EnclaveDeploymentEnv {
  if (typeof process === 'undefined') return 'unknown';

  // VERCEL_ENV is authoritative on the server. If it is present but invalid,
  // do not downgrade to a client/build-time hint or local development.
  const serverRaw = (process.env.VERCEL_ENV || '').trim().toLowerCase();
  if (serverRaw) {
    if (serverRaw === 'production') return 'production';
    if (serverRaw === 'preview') return 'preview';
    if (serverRaw === 'development') return process.env.NODE_ENV === 'production' ? 'unknown' : 'local';
    return 'unknown';
  }

  // Next.js statically inlines NEXT_PUBLIC_* values for browser bundles.
  const publicRaw = (process.env.NEXT_PUBLIC_VERCEL_ENV || '').trim().toLowerCase();
  if (publicRaw) {
    if (publicRaw === 'production') return 'production';
    if (publicRaw === 'preview') return 'preview';
    if (publicRaw === 'development') return process.env.NODE_ENV === 'production' ? 'unknown' : 'local';
    return 'unknown';
  }

  // A production build/runtime without a deployment marker is not local.
  if (process.env.NODE_ENV === 'production') return 'unknown';
  return 'local';
}

function assertKnownDeploymentEnv(env: EnclaveDeploymentEnv, service: string): void {
  if (env === 'unknown') {
    throw new Error(`[ENV_BOUNDARY_ERROR] Deployment environment is unknown; refusing ${service} credential resolution.`);
  }
}

function isValidHttpUrl(candidate: string): boolean {
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function normalizeUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

/**
 * Resolves distributed Redis REST credentials enforcing Preview/Production isolation.
 * Throws fail-closed `[ENV_BOUNDARY_ERROR]` when configuration is missing or violates boundaries.
 */
export function resolveRedisConfig(explicit?: {
  redisUrl?: string;
  redisToken?: string;
}): ResolvedRedisConfig {
  const env = getEnclaveDeploymentEnv();
  assertKnownDeploymentEnv(env, 'Redis');

  const hasExplicitUrl = explicit?.redisUrl !== undefined;
  const hasExplicitToken = explicit?.redisToken !== undefined;
  if (hasExplicitUrl !== hasExplicitToken) {
    throw new Error('[ENV_BOUNDARY_ERROR] Explicit Redis configuration must provide both URL and token.');
  }

  const stagingUrl = normalizeUrl(
    process.env.STAGING_ENCLAVE_REDIS_REST_URL || process.env.STAGING_UPSTASH_REDIS_REST_URL || ''
  );
  const stagingToken = (
    process.env.STAGING_ENCLAVE_REDIS_REST_TOKEN || process.env.STAGING_UPSTASH_REDIS_REST_TOKEN || ''
  ).trim();
  const productionUrl = normalizeUrl(
    process.env.ENCLAVE_REDIS_REST_URL || process.env.UPSTASH_REDIS_REST_URL || ''
  );
  const productionToken = (
    process.env.ENCLAVE_REDIS_REST_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || ''
  ).trim();

  if (env === 'preview') {
    if (!stagingUrl || !stagingToken || !isValidHttpUrl(stagingUrl)) {
      throw new Error('[ENV_BOUNDARY_ERROR] Preview requires isolated staging Redis credentials. Refusing Production Redis or in-memory fallback.');
    }
    const productionEndpoints = [
      process.env.ENCLAVE_REDIS_REST_URL,
      process.env.UPSTASH_REDIS_REST_URL
    ].filter((value): value is string => Boolean(value)).map(normalizeUrl);
    const productionTokens = [
      process.env.ENCLAVE_REDIS_REST_TOKEN,
      process.env.UPSTASH_REDIS_REST_TOKEN
    ].filter((value): value is string => Boolean(value)).map((value) => value.trim());
    if (productionEndpoints.includes(stagingUrl) || productionTokens.includes(stagingToken)) {
      throw new Error('[ENV_BOUNDARY_ERROR] Preview staging Redis endpoint or token matches Production Redis configuration. Refusing shared Redis connection.');
    }
    if (hasExplicitUrl) {
      const cleanUrl = normalizeUrl(explicit!.redisUrl!);
      const cleanToken = explicit!.redisToken!.trim();
      if (!isValidHttpUrl(cleanUrl) || !cleanToken || cleanUrl !== stagingUrl || cleanToken !== stagingToken) {
        throw new Error('[ENV_BOUNDARY_ERROR] Explicit Redis credentials are not the configured isolated Preview Redis credentials.');
      }
    }
    return { url: stagingUrl, token: stagingToken, env, source: 'staging' };
  }

  if (env === 'production') {
    if (!productionUrl || !productionToken || !isValidHttpUrl(productionUrl)) {
      throw new Error('[ENV_BOUNDARY_ERROR] Production deployment requires valid distributed Redis credentials. Failing closed.');
    }
    if (hasExplicitUrl) {
      const cleanUrl = normalizeUrl(explicit!.redisUrl!);
      const cleanToken = explicit!.redisToken!.trim();
      if (!isValidHttpUrl(cleanUrl) || !cleanToken || cleanUrl !== productionUrl || cleanToken !== productionToken) {
        throw new Error('[ENV_BOUNDARY_ERROR] Explicit Redis credentials do not match configured Production Redis credentials.');
      }
    }
    return { url: productionUrl, token: productionToken, env, source: hasExplicitUrl ? 'explicit' : 'production' };
  }

  // Explicit credentials are permitted only for local development/test tools.
  if (hasExplicitUrl) {
    const cleanUrl = normalizeUrl(explicit!.redisUrl!);
    const cleanToken = explicit!.redisToken!.trim();
    if (!isValidHttpUrl(cleanUrl) || !cleanToken) {
      throw new Error('[ENV_BOUNDARY_ERROR] Explicit Redis REST configuration is invalid.');
    }
    return { url: cleanUrl, token: cleanToken, env, source: 'explicit' };
  }

  if (!productionUrl || !productionToken || !isValidHttpUrl(productionUrl)) {
    throw new Error('[ENV_BOUNDARY_ERROR] Local Redis REST credentials are missing or invalid.');
  }
  return { url: productionUrl, token: productionToken, env, source: 'production' };
}

/**
 * Attempts Redis config resolution for store adapters.
 * - In `preview` and `production` (or when `NODE_ENV === 'production'`), fails closed by throwing.
 * - In `local` dev/test (`NODE_ENV !== 'production'`), returns null to allow InMemory adapter fallback.
 */
export function tryResolveRedisConfig(): ResolvedRedisConfig | null {
  const env = getEnclaveDeploymentEnv();
  const isNodeProduction = process.env.NODE_ENV === 'production';

  if (env === 'unknown') {
    throw new Error('[ENV_BOUNDARY_ERROR] Deployment environment is unknown; refusing Redis adapter selection.');
  }

  if (env === 'preview' || env === 'production' || isNodeProduction) {
    return resolveRedisConfig();
  }

  const rawUrl = process.env.ENCLAVE_REDIS_REST_URL || process.env.UPSTASH_REDIS_REST_URL;
  const rawToken = process.env.ENCLAVE_REDIS_REST_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!rawUrl || !rawToken) {
    return null;
  }

  return resolveRedisConfig();
}

/**
 * Resolves the authoritative server-side Firebase Project ID for ID token verification.
 * Removes hardcoded Production `enclave-1cd2f` fallback across Preview and Production.
 */
export function resolveServerFirebaseProjectId(): string {
  const env = getEnclaveDeploymentEnv();
  assertKnownDeploymentEnv(env, 'Firebase');

  if (env === 'preview') {
    const stagingProjectId = (
      process.env.STAGING_FIREBASE_PROJECT_ID ||
      process.env.NEXT_PUBLIC_STAGING_FIREBASE_PROJECT_ID ||
      ''
    ).trim();

    if (!stagingProjectId) {
      throw new Error(
        '[ENV_BOUNDARY_ERROR] Preview requires STAGING_FIREBASE_PROJECT_ID or NEXT_PUBLIC_STAGING_FIREBASE_PROJECT_ID. Refusing Production Firebase fallback.'
      );
    }

    const sharedProdId = (
      process.env.FIREBASE_PROJECT_ID ||
      process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID ||
      ''
    ).trim();

    if (
      stagingProjectId === PRODUCTION_FIREBASE_PROJECT_ID ||
      (sharedProdId && stagingProjectId === sharedProdId)
    ) {
      throw new Error(
        '[ENV_BOUNDARY_ERROR] Preview Firebase staging project ID must be distinct from Production Firebase project.'
      );
    }

    return stagingProjectId;
  }

  if (env === 'production') {
    const prodProjectId = (
      process.env.FIREBASE_PROJECT_ID ||
      process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID ||
      ''
    ).trim();

    if (!prodProjectId) {
      throw new Error(
        '[ENV_BOUNDARY_ERROR] Production FIREBASE_PROJECT_ID is not configured.'
      );
    }

    return prodProjectId;
  }

  // Local dev / unit tests
  const localProjectId = (
    process.env.FIREBASE_PROJECT_ID ||
    process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID ||
    ''
  ).trim();

  if (localProjectId) {
    return localProjectId;
  }

  if (process.env.NODE_ENV === 'test') {
    return 'enclave-test-project';
  }

  throw new Error(
    '[ENV_BOUNDARY_ERROR] FIREBASE_PROJECT_ID is missing in local environment.'
  );
}

/**
 * Resolves client-side Firebase configuration using static NEXT_PUBLIC_* accesses
 * so Next.js/Turbopack cleanly inlines environment-appropriate public config.
 * Never embeds hardcoded Production Firebase credentials or fallbacks.
 */
export function resolveClientFirebaseConfig(): ClientFirebaseConfig {
  const vercelEnv = (
    process.env.NEXT_PUBLIC_VERCEL_ENV ||
    process.env.VERCEL_ENV ||
    ''
  )
    .trim()
    .toLowerCase();

  if (!['preview', 'production', 'development', ''].includes(vercelEnv) && process.env.NODE_ENV === 'production') {
    throw new Error('[ENV_BOUNDARY_ERROR] Client deployment environment is unknown. Refusing Firebase configuration.');
  }
  if (!vercelEnv && process.env.NODE_ENV === 'production') {
    throw new Error('[ENV_BOUNDARY_ERROR] Client deployment environment marker is missing. Refusing Firebase configuration.');
  }

  if (vercelEnv === 'preview') {
    const apiKey = (process.env.NEXT_PUBLIC_STAGING_FIREBASE_API_KEY || '').trim();
    const authDomain = (process.env.NEXT_PUBLIC_STAGING_FIREBASE_AUTH_DOMAIN || '').trim();
    const projectId = (process.env.NEXT_PUBLIC_STAGING_FIREBASE_PROJECT_ID || '').trim();
    const storageBucket = (process.env.NEXT_PUBLIC_STAGING_FIREBASE_STORAGE_BUCKET || '').trim();
    const messagingSenderId = (process.env.NEXT_PUBLIC_STAGING_FIREBASE_MESSAGING_SENDER_ID || '').trim();
    const appId = (process.env.NEXT_PUBLIC_STAGING_FIREBASE_APP_ID || '').trim();
    const measurementId = (process.env.NEXT_PUBLIC_STAGING_FIREBASE_MEASUREMENT_ID || '').trim() || undefined;

    if (!apiKey || !authDomain || !projectId || !appId) {
      throw new Error(
        '[ENV_BOUNDARY_ERROR] Preview Firebase staging configuration is missing (NEXT_PUBLIC_STAGING_FIREBASE_*). Refusing Production Firebase fallback.'
      );
    }

    if (
      projectId === PRODUCTION_FIREBASE_PROJECT_ID ||
      authDomain === PRODUCTION_FIREBASE_AUTH_DOMAIN
    ) {
      throw new Error(
        '[ENV_BOUNDARY_ERROR] Preview Firebase configuration cannot target Production Firebase project.'
      );
    }

    return {
      apiKey,
      authDomain,
      projectId,
      storageBucket: storageBucket || `${projectId}.firebasestorage.app`,
      messagingSenderId,
      appId,
      measurementId
    };
  }

  const apiKey = (process.env.NEXT_PUBLIC_FIREBASE_API_KEY || '').trim();
  const authDomain = (process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN || '').trim();
  const projectId = (process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || '').trim();
  const storageBucket = (process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET || '').trim();
  const messagingSenderId = (process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID || '').trim();
  const appId = (process.env.NEXT_PUBLIC_FIREBASE_APP_ID || '').trim();
  const measurementId = (process.env.NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID || '').trim() || undefined;

  if (apiKey && authDomain && projectId && appId) {
    return {
      apiKey,
      authDomain,
      projectId,
      storageBucket: storageBucket || `${projectId}.firebasestorage.app`,
      messagingSenderId,
      appId,
      measurementId
    };
  }

  if (vercelEnv !== 'production' && process.env.NODE_ENV === 'test') {
    return {
      apiKey: 'test-firebase-api-key',
      authDomain: 'enclave-test.firebaseapp.com',
      projectId: 'enclave-test-project',
      storageBucket: 'enclave-test.firebasestorage.app',
      messagingSenderId: '000000000000',
      appId: '1:000000000000:web:test'
    };
  }

  throw new Error(
    '[ENV_BOUNDARY_ERROR] Firebase client configuration (NEXT_PUBLIC_FIREBASE_*) is missing.'
  );
}

/**
 * Resolves the canonical origin URL for outbound verification/reset links.
 * In Preview, ignores shared `APP_URL` / `APP_BASE_URL` / `NEXT_PUBLIC_APP_URL`
 * and rejects any Production origin (`enclave.vercel.app`, etc.).
 */
export function resolveAppBaseUrl(req?: Request): string {
  const env = getEnclaveDeploymentEnv();
  assertKnownDeploymentEnv(env, 'canonical URL');

  if (env === 'preview') {
    const candidates: string[] = [];

    const explicitStaging =
      process.env.STAGING_APP_URL ||
      process.env.STAGING_APP_BASE_URL ||
      process.env.NEXT_PUBLIC_STAGING_APP_URL;
    if (explicitStaging && explicitStaging.trim()) {
      candidates.push(explicitStaging.trim());
    }

    const vercelHost = process.env.VERCEL_URL || process.env.NEXT_PUBLIC_VERCEL_URL;
    if (vercelHost && vercelHost.trim()) {
      const hostClean = vercelHost.trim().replace(/^https?:\/\//, '');
      candidates.push(`https://${hostClean}`);
    }

    // Do not trust the inbound Host header/request origin as a canonical
    // deployment URL. Only explicit staging configuration or Vercel's
    // deployment-provided VERCEL_URL may establish the Preview origin.

    for (const candidate of candidates) {
      const normalized = normalizeUrl(candidate);
      if (!isValidHttpUrl(normalized)) continue;
      const parsed = new URL(normalized);
      if (PRODUCTION_CANONICAL_HOSTNAMES.has(parsed.hostname.toLowerCase())) {
        throw new Error(
          '[ENV_BOUNDARY_ERROR] Preview canonical URL resolved to a Production origin. Refusing cross-environment link leakage.'
        );
      }
      return normalized;
    }

    throw new Error(
      '[ENV_BOUNDARY_ERROR] Preview canonical origin (STAGING_APP_URL or VERCEL_URL) could not be resolved safely.'
    );
  }

  const configured =
    process.env.APP_URL ||
    process.env.APP_BASE_URL ||
    process.env.NEXT_PUBLIC_APP_URL;
  if (configured && configured.trim().length > 0) {
    return normalizeUrl(configured);
  }

  if (process.env.VERCEL_URL && process.env.VERCEL_URL.trim().length > 0) {
    const hostClean = process.env.VERCEL_URL.trim().replace(/^https?:\/\//, '');
    return `https://${normalizeUrl(hostClean)}`;
  }

  if (req) {
    try {
      const url = new URL(req.url);
      return `${url.protocol}//${url.host}`;
    } catch {
      // Ignore malformed request URL
    }
  }

  if (env === 'production') {
    return 'https://enclave.vercel.app';
  }

  return 'http://localhost:3000';
}

/**
 * Resolves outbound transactional email credentials.
 * In Preview, never falls back to Production `BREVO_API_KEY`; disables delivery
 * fail-safely unless an isolated `STAGING_BREVO_API_KEY` is configured.
 */
export function resolveEmailDeliveryConfig(): ResolvedEmailDeliveryConfig {
  const env = getEnclaveDeploymentEnv();

  if (env === 'unknown') {
    return {
      enabled: false,
      env,
      senderEmail: 'staging-noreply@enclave.local',
      senderName: 'ENCLAVE Disabled Dispatch',
      disabledReason: '[ENV_BOUNDARY_ERROR] Email delivery disabled because deployment environment is unknown.'
    };
  }

  if (env === 'preview') {
    const mode = (process.env.STAGING_EMAIL_MODE || '').trim().toLowerCase();
    const stagingKey = (process.env.STAGING_BREVO_API_KEY || '').trim();
    const prodKey = (process.env.BREVO_API_KEY || '').trim();
    const senderEmail = (process.env.STAGING_BREVO_SENDER_EMAIL || 'staging-noreply@enclave.local').trim();
    const senderName = (process.env.STAGING_BREVO_SENDER_NAME || 'ENCLAVE Staging Dispatch').trim();
    const allowlistRaw = (process.env.STAGING_EMAIL_RECIPIENT_ALLOWLIST || '').trim();
    const allowedRecipients = [...new Set(allowlistRaw.split(',').map((v) => v.trim().toLowerCase()).filter(Boolean))];
    const validAllowlist = allowedRecipients.length > 0 && allowedRecipients.every((email) =>
      /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(email)
    );

    if (mode !== 'enabled') {
      return { enabled: false, env, senderEmail, senderName, disabledReason: 'Preview outbound email is disabled unless STAGING_EMAIL_MODE=enabled is explicitly configured.' };
    }
    if (!stagingKey || stagingKey.length <= 10) {
      return { enabled: false, env, senderEmail, senderName, disabledReason: 'Preview outbound email requires an isolated STAGING_BREVO_API_KEY.' };
    }
    if (prodKey && stagingKey === prodKey) {
      return { enabled: false, env, senderEmail, senderName, disabledReason: '[ENV_BOUNDARY_ERROR] Preview staging email key matches Production key. Refusing shared credentials.' };
    }
    if (!validAllowlist) {
      return { enabled: false, env, senderEmail, senderName, disabledReason: '[ENV_BOUNDARY_ERROR] Preview email requires a non-empty STAGING_EMAIL_RECIPIENT_ALLOWLIST containing valid exact email addresses.' };
    }

    return { enabled: true, env, apiKey: stagingKey, senderEmail, senderName, allowedRecipients };
  }

  const apiKey = (process.env.BREVO_API_KEY || '').trim();
  const senderEmail = (process.env.BREVO_SENDER_EMAIL || 'enclave.support.legal@gmail.com').trim();
  const senderName = (process.env.BREVO_SENDER_NAME || 'enclave.verify').trim();

  if (!apiKey || apiKey.length <= 10) {
    return { enabled: false, env, senderEmail, senderName, disabledReason: 'Brevo email service is not configured. Set BREVO_API_KEY in environment.' };
  }

  return { enabled: true, env, apiKey, senderEmail, senderName };
}
