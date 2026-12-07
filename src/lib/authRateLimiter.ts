/**
 * ENCLAVE — Authentication & Session Rate Limiter Integration Layer
 *
 * Implements standardized, multi-dimensional rate limiting for all authentication,
 * registration, password reset, email verification, and session management routes.
 *
 * Architectural Invariants:
 * 1. Multi-Dimensional Enforcement: Correlates volume across IP, Account (Email Hash),
 *    User ID, Subnet, and Action dimensions.
 * 2. Privacy-First Zero-Knowledge: Plaintext emails and IPs are NEVER persisted;
 *    identifiers are cryptographically pseudonymized (HMAC-SHA256 / SHA-256).
 * 3. Account Enumeration Resistance: Public error messages and response structures
 *    are uniform; rate-limit rejection never reveals whether an account exists.
 * 4. Strict Fail-Closed Outage Policy: Sensitive auth operations return HTTP 503
 *    when Redis rate enforcement is unreachable. Zero fail-open. No in-memory fallback.
 * 5. Deterministic Ambiguous Ingress: Rejects anonymous registrations with ambiguous
 *    network origins; constrains ambiguous traffic on other endpoints.
 */

import { NextResponse } from 'next/server';
import { createHash } from 'node:crypto';
import {
  checkRateLimitSequential,
  type RateLimitDimension,
  type RateLimitResult,
  type RateLimitEngineOptions
} from './rateLimitEngine';
import {
  extractTrustedClientIp,
  pseudonymizeClientIp,
  pseudonymizeSubnet,
  getClientIpSubnet,
  getPepperRotationConfig,
  type PepperRotationConfig,
  AMBIGUOUS_INGRESS_IP
} from './trustedClientIp';

export interface AuthRateLimiterOptions extends RateLimitEngineOptions {
  pepperConfig?: PepperRotationConfig;
  skipIp?: boolean;
}

export interface AuthRateLimitCheckResult {
  allowed: boolean;
  response?: NextResponse;
  result?: RateLimitResult;
}

/**
 * Constructs IP rate-limiting dimensions, supporting dual-key continuity during pepper rotation.
 */
export function buildIpDimensions(
  ip: string,
  name: string,
  policy: {
    windowMs: number;
    maxAllowed: number;
    lockoutThreshold?: number;
    lockoutMs?: number;
  },
  customPepper?: PepperRotationConfig
): RateLimitDimension[] {
  const pepper = getPepperRotationConfig(customPepper);
  const dims: RateLimitDimension[] = [];

  // Previous pepper dimension evaluated first if transition window is active
  if (pepper.previous) {
    dims.push({
      name,
      identifier: pseudonymizeClientIp(ip, pepper.previous),
      windowMs: policy.windowMs,
      maxAllowed: policy.maxAllowed,
      lockoutThreshold: policy.lockoutThreshold,
      lockoutMs: policy.lockoutMs
    });
  }

  // Active authoritative pepper dimension
  dims.push({
    name,
    identifier: pseudonymizeClientIp(ip, pepper.active),
    windowMs: policy.windowMs,
    maxAllowed: policy.maxAllowed,
    lockoutThreshold: policy.lockoutThreshold,
    lockoutMs: policy.lockoutMs
  });

  return dims;
}

/**
 * Constructs Subnet rate-limiting dimensions, supporting dual-key continuity during pepper rotation.
 */
export function buildSubnetDimensions(
  ip: string,
  name: string,
  policy: { windowMs: number; maxAllowed: number },
  customPepper?: PepperRotationConfig
): RateLimitDimension[] {
  const pepper = getPepperRotationConfig(customPepper);
  const subnet = getClientIpSubnet(ip);
  if (subnet === 'ambiguous_subnet' || subnet === 'invalid_subnet') {
    return [
      {
        name,
        identifier: 'ambiguous_subnet',
        windowMs: policy.windowMs,
        maxAllowed: policy.maxAllowed
      }
    ];
  }

  const dims: RateLimitDimension[] = [];
  if (pepper.previous) {
    dims.push({
      name,
      identifier: pseudonymizeSubnet(subnet, pepper.previous),
      windowMs: policy.windowMs,
      maxAllowed: policy.maxAllowed
    });
  }

  dims.push({
    name,
    identifier: pseudonymizeSubnet(subnet, pepper.active),
    windowMs: policy.windowMs,
    maxAllowed: policy.maxAllowed
  });

  return dims;
}

/**
 * Normalizes and hashes an email address for privacy-preserving rate limiting.
 * Returns a 32-character hex digest.
 */
export function hashAccountIdentifier(email: string): string {
  if (!email || typeof email !== 'string') return 'anonymous_account';
  const normalized = email.trim().toLowerCase();
  return createHash('sha256').update(`enclave:account:${normalized}`).digest('hex').slice(0, 32);
}

/**
 * Hashes a token string for rate-limiting dimensions.
 */
export function hashTokenIdentifier(token: string): string {
  if (!token || typeof token !== 'string') return 'anonymous_token';
  return createHash('sha256').update(`enclave:token:${token.trim()}`).digest('hex').slice(0, 32);
}

/**
 * Constructs a standardized HTTP response for rate-limiting outcomes.
 */
export function buildRateLimitResponse(result: RateLimitResult): NextResponse {
  if (result.status === 'RATE_LIMITED') {
    const retrySec = result.retryAfterSeconds || 60;
    return NextResponse.json(
      {
        error: `Too many requests. Please wait ${retrySec} seconds before retrying.`,
        retryAfter: retrySec,
        code: 'RATE_LIMITED'
      },
      {
        status: 429,
        headers: {
          'Retry-After': String(retrySec),
          'Cache-Control': 'no-store, no-cache, must-revalidate'
        }
      }
    );
  }

  if (result.status === 'REDIS_UNAVAILABLE' || result.status === 'INTERNAL_FAILURE') {
    return NextResponse.json(
      {
        error: 'Authentication security service temporarily unavailable. Please try again shortly.',
        code: 'RATE_LIMIT_UNAVAILABLE'
      },
      {
        status: 503,
        headers: {
          'Retry-After': '30',
          'Cache-Control': 'no-store, no-cache, must-revalidate'
        }
      }
    );
  }

  if (result.status === 'INVALID_IDENTITY' || result.status === 'INVALID_POLICY') {
    return NextResponse.json(
      {
        error: 'Invalid request security parameters.',
        code: 'INVALID_REQUEST_PARAMETERS'
      },
      {
        status: 400,
        headers: { 'Cache-Control': 'no-store, no-cache, must-revalidate' }
      }
    );
  }

  // Fallback generic security denial
  return NextResponse.json(
    { error: 'Security validation failed.', code: 'SECURITY_DENIAL' },
    { status: 403, headers: { 'Cache-Control': 'no-store, no-cache, must-revalidate' } }
  );
}

/**
 * POST /api/auth/login
 * Dimensions:
 * - Account (Email Hash): 5 attempts / 15m; Lockout: 15m after 5 excess failures
 * - IP (Pseudonymized, Dual-Pepper aware): 15 attempts / 15m; Lockout: 15m after 10 excess failures
 */
export async function checkLoginRateLimit(
  request: Request,
  email?: string,
  options?: AuthRateLimiterOptions
): Promise<AuthRateLimitCheckResult> {
  try {
    const ipInfo = extractTrustedClientIp(request);
    const dimensions: RateLimitDimension[] = [];

    // Account dimension (if email provided)
    if (email && typeof email === 'string' && email.includes('@')) {
      dimensions.push({
        name: 'account_login',
        identifier: hashAccountIdentifier(email),
        windowMs: 900000, // 15 minutes
        maxAllowed: 5,
        lockoutThreshold: 5,
        lockoutMs: 900000
      });
    }

    // IP dimensions (active + previous during pepper rotation)
    dimensions.push(
      ...buildIpDimensions(
        ipInfo.ip,
        'ip_login',
        {
          windowMs: 900000,
          maxAllowed: 15,
          lockoutThreshold: 10,
          lockoutMs: 900000
        },
        options?.pepperConfig
      )
    );

    const result = await checkRateLimitSequential(dimensions, options);
    if (!result.allowed) {
      return { allowed: false, response: buildRateLimitResponse(result), result };
    }
    return { allowed: true, result };
  } catch (err: unknown) {
    return {
      allowed: false,
      response: buildRateLimitResponse({
        status: 'REDIS_UNAVAILABLE',
        allowed: false,
        dimension: 'pepper_config',
        remaining: 0,
        limit: 0,
        resetMs: 30000,
        retryAfterSeconds: 30,
        isLocked: false,
        error: `Pepper configuration error: ${err instanceof Error ? err.message : String(err)}`
      })
    };
  }
}

/**
 * POST /api/auth/register
 * Dimensions:
 * - Account (Email Hash): 3 registrations / 1 hr (prevents harassment targeting a specific email)
 * - IP (Pseudonymized, Dual-Pepper aware): 3 registrations / 15m
 * - Subnet (/24 or /48, Dual-Pepper aware): 10 registrations / 1m
 */
export async function checkRegisterSubmitRateLimit(
  request: Request,
  email?: string,
  options?: AuthRateLimiterOptions
): Promise<AuthRateLimitCheckResult> {
  try {
    const ipInfo = extractTrustedClientIp(request);

    // Ingress protection: Reject anonymous signups from ambiguous or unverifiable edge origins
    if (ipInfo.isAmbiguous) {
      return {
        allowed: false,
        response: NextResponse.json(
          {
            error: 'Registration cannot be completed from an ambiguous network origin.',
            code: 'AMBIGUOUS_INGRESS_REJECTED'
          },
          { status: 400, headers: { 'Cache-Control': 'no-store, no-cache, must-revalidate' } }
        )
      };
    }

    const dimensions: RateLimitDimension[] = [];

    if (email && typeof email === 'string' && email.includes('@')) {
      dimensions.push({
        name: 'account_register',
        identifier: hashAccountIdentifier(email),
        windowMs: 3600000, // 1 hour
        maxAllowed: 3
      });
    }

    dimensions.push(
      ...buildIpDimensions(
        ipInfo.ip,
        'ip_register',
        { windowMs: 900000, maxAllowed: 3 },
        options?.pepperConfig
      )
    );

    dimensions.push(
      ...buildSubnetDimensions(
        ipInfo.ip,
        'subnet_register',
        { windowMs: 60000, maxAllowed: 10 },
        options?.pepperConfig
      )
    );

    const result = await checkRateLimitSequential(dimensions, options);
    if (!result.allowed) {
      return { allowed: false, response: buildRateLimitResponse(result), result };
    }
    return { allowed: true, result };
  } catch (err: unknown) {
    return {
      allowed: false,
      response: buildRateLimitResponse({
        status: 'REDIS_UNAVAILABLE',
        allowed: false,
        dimension: 'pepper_config',
        remaining: 0,
        limit: 0,
        resetMs: 30000,
        retryAfterSeconds: 30,
        isLocked: false,
        error: `Pepper configuration error: ${err instanceof Error ? err.message : String(err)}`
      })
    };
  }
}

/**
 * GET /api/auth/register
 * Verification status / user existence check.
 * Dimensions:
 * - IP (Dual-Pepper aware): 30 queries / 1m (prevents automated account enumeration)
 */
export async function checkRegisterCheckRateLimit(
  request: Request,
  options?: AuthRateLimiterOptions
): Promise<AuthRateLimitCheckResult> {
  try {
    const ipInfo = extractTrustedClientIp(request);
    const dimensions: RateLimitDimension[] = buildIpDimensions(
      ipInfo.ip,
      'ip_register_check',
      { windowMs: 60000, maxAllowed: 30 },
      options?.pepperConfig
    );

    const result = await checkRateLimitSequential(dimensions, options);
    if (!result.allowed) {
      return { allowed: false, response: buildRateLimitResponse(result), result };
    }
    return { allowed: true, result };
  } catch (err: unknown) {
    return {
      allowed: false,
      response: buildRateLimitResponse({
        status: 'REDIS_UNAVAILABLE',
        allowed: false,
        dimension: 'pepper_config',
        remaining: 0,
        limit: 0,
        resetMs: 30000,
        retryAfterSeconds: 30,
        isLocked: false,
        error: `Pepper configuration error: ${err instanceof Error ? err.message : String(err)}`
      })
    };
  }
}

/**
 * POST /api/auth/google
 * Dimensions:
 * - Google UID (if decoded): 20 authentications / 15m
 * - IP (Dual-Pepper aware): 30 authentications / 15m
 */
export async function checkGoogleAuthRateLimit(
  request: Request,
  uid?: string,
  options?: AuthRateLimiterOptions
): Promise<AuthRateLimitCheckResult> {
  try {
    const ipInfo = extractTrustedClientIp(request);
    const dimensions: RateLimitDimension[] = [];

    if (uid && typeof uid === 'string') {
      dimensions.push({
        name: 'google_uid',
        identifier: hashAccountIdentifier(uid),
        windowMs: 900000, // 15 minutes
        maxAllowed: 20
      });
    }

    if (!options?.skipIp) {
      dimensions.push(
        ...buildIpDimensions(
          ipInfo.ip,
          'ip_google_auth',
          { windowMs: 900000, maxAllowed: 30 },
          options?.pepperConfig
        )
      );
    }

    const result = await checkRateLimitSequential(dimensions, options);
    if (!result.allowed) {
      return { allowed: false, response: buildRateLimitResponse(result), result };
    }
    return { allowed: true, result };
  } catch (err: unknown) {
    return {
      allowed: false,
      response: buildRateLimitResponse({
        status: 'REDIS_UNAVAILABLE',
        allowed: false,
        dimension: 'pepper_config',
        remaining: 0,
        limit: 0,
        resetMs: 30000,
        retryAfterSeconds: 30,
        isLocked: false,
        error: `Pepper configuration error: ${err instanceof Error ? err.message : String(err)}`
      })
    };
  }
}

/**
 * POST /api/auth/reset-password (action: 'request')
 * Dimensions:
 * - Target Email: 3 requests / 30m (prevents Brevo exhaustion and inbox flooding)
 * - IP (Dual-Pepper aware): 5 requests / 30m
 */
export async function checkPasswordResetRequestRateLimit(
  request: Request,
  email?: string,
  options?: AuthRateLimiterOptions
): Promise<AuthRateLimitCheckResult> {
  try {
    const ipInfo = extractTrustedClientIp(request);
    const dimensions: RateLimitDimension[] = [];

    if (email && typeof email === 'string' && email.includes('@')) {
      dimensions.push({
        name: 'account_reset_request',
        identifier: hashAccountIdentifier(email),
        windowMs: 1800000, // 30 minutes
        maxAllowed: 3
      });
    }

    dimensions.push(
      ...buildIpDimensions(
        ipInfo.ip,
        'ip_reset_request',
        { windowMs: 1800000, maxAllowed: 5 },
        options?.pepperConfig
      )
    );

    const result = await checkRateLimitSequential(dimensions, options);
    if (!result.allowed) {
      return { allowed: false, response: buildRateLimitResponse(result), result };
    }
    return { allowed: true, result };
  } catch (err: unknown) {
    return {
      allowed: false,
      response: buildRateLimitResponse({
        status: 'REDIS_UNAVAILABLE',
        allowed: false,
        dimension: 'pepper_config',
        remaining: 0,
        limit: 0,
        resetMs: 30000,
        retryAfterSeconds: 30,
        isLocked: false,
        error: `Pepper configuration error: ${err instanceof Error ? err.message : String(err)}`
      })
    };
  }
}

/**
 * POST /api/auth/reset-password (action: 'verify')
 * Dimensions:
 * - IP (Dual-Pepper aware): 15 verifications / 15m
 */
export async function checkPasswordResetVerifyRateLimit(
  request: Request,
  options?: AuthRateLimiterOptions
): Promise<AuthRateLimitCheckResult> {
  try {
    const ipInfo = extractTrustedClientIp(request);
    const dimensions: RateLimitDimension[] = buildIpDimensions(
      ipInfo.ip,
      'ip_reset_verify',
      { windowMs: 900000, maxAllowed: 15 },
      options?.pepperConfig
    );

    const result = await checkRateLimitSequential(dimensions, options);
    if (!result.allowed) {
      return { allowed: false, response: buildRateLimitResponse(result), result };
    }
    return { allowed: true, result };
  } catch (err: unknown) {
    return {
      allowed: false,
      response: buildRateLimitResponse({
        status: 'REDIS_UNAVAILABLE',
        allowed: false,
        dimension: 'pepper_config',
        remaining: 0,
        limit: 0,
        resetMs: 30000,
        retryAfterSeconds: 30,
        isLocked: false,
        error: `Pepper configuration error: ${err instanceof Error ? err.message : String(err)}`
      })
    };
  }
}

/**
 * POST /api/auth/reset-password (action: 'reset')
 * Dimensions:
 * - Token Hash (if provided): 5 resets / 15m
 * - IP (Dual-Pepper aware): 10 resets / 15m
 */
export async function checkPasswordResetSubmitRateLimit(
  request: Request,
  token?: string,
  options?: AuthRateLimiterOptions
): Promise<AuthRateLimitCheckResult> {
  try {
    const ipInfo = extractTrustedClientIp(request);
    const dimensions: RateLimitDimension[] = [];

    if (token && typeof token === 'string') {
      dimensions.push({
        name: 'token_reset_submit',
        identifier: hashTokenIdentifier(token),
        windowMs: 900000, // 15 minutes
        maxAllowed: 5
      });
    }

    dimensions.push(
      ...buildIpDimensions(
        ipInfo.ip,
        'ip_reset_submit',
        { windowMs: 900000, maxAllowed: 10 },
        options?.pepperConfig
      )
    );

    const result = await checkRateLimitSequential(dimensions, options);
    if (!result.allowed) {
      return { allowed: false, response: buildRateLimitResponse(result), result };
    }
    return { allowed: true, result };
  } catch (err: unknown) {
    return {
      allowed: false,
      response: buildRateLimitResponse({
        status: 'REDIS_UNAVAILABLE',
        allowed: false,
        dimension: 'pepper_config',
        remaining: 0,
        limit: 0,
        resetMs: 30000,
        retryAfterSeconds: 30,
        isLocked: false,
        error: `Pepper configuration error: ${err instanceof Error ? err.message : String(err)}`
      })
    };
  }
}

/**
 * POST /api/auth/verify-email (action: 'verify')
 * 6-digit PIN / verification token submission brute force defense.
 * Dimensions:
 * - Account (Email Hash): 5 attempts / 15m; Lockout: 15m after 5 excess failures
 * - IP (Dual-Pepper aware): 15 attempts / 15m
 */
export async function checkEmailVerifySubmitRateLimit(
  request: Request,
  email?: string,
  options?: AuthRateLimiterOptions
): Promise<AuthRateLimitCheckResult> {
  try {
    const ipInfo = extractTrustedClientIp(request);
    const dimensions: RateLimitDimension[] = [];

    if (email && typeof email === 'string' && email.includes('@')) {
      dimensions.push({
        name: 'account_verify_submit',
        identifier: hashAccountIdentifier(email),
        windowMs: 900000, // 15 minutes
        maxAllowed: 5,
        lockoutThreshold: 5,
        lockoutMs: 900000
      });
    }

    dimensions.push(
      ...buildIpDimensions(
        ipInfo.ip,
        'ip_verify_submit',
        { windowMs: 900000, maxAllowed: 15 },
        options?.pepperConfig
      )
    );

    const result = await checkRateLimitSequential(dimensions, options);
    if (!result.allowed) {
      return { allowed: false, response: buildRateLimitResponse(result), result };
    }
    return { allowed: true, result };
  } catch (err: unknown) {
    return {
      allowed: false,
      response: buildRateLimitResponse({
        status: 'REDIS_UNAVAILABLE',
        allowed: false,
        dimension: 'pepper_config',
        remaining: 0,
        limit: 0,
        resetMs: 30000,
        retryAfterSeconds: 30,
        isLocked: false,
        error: `Pepper configuration error: ${err instanceof Error ? err.message : String(err)}`
      })
    };
  }
}

/**
 * POST /api/auth/verify-email (action: 'resend')
 * Resend verification email token.
 * Dimensions:
 * - Account (Email Hash): 3 requests / 15m
 * - IP (Dual-Pepper aware): 5 requests / 15m
 */
export async function checkEmailVerifyResendRateLimit(
  request: Request,
  email?: string,
  options?: AuthRateLimiterOptions
): Promise<AuthRateLimitCheckResult> {
  try {
    const ipInfo = extractTrustedClientIp(request);
    const dimensions: RateLimitDimension[] = [];

    if (email && typeof email === 'string' && email.includes('@')) {
      dimensions.push({
        name: 'account_verify_resend',
        identifier: hashAccountIdentifier(email),
        windowMs: 900000, // 15 minutes
        maxAllowed: 3
      });
    }

    dimensions.push(
      ...buildIpDimensions(
        ipInfo.ip,
        'ip_verify_resend',
        { windowMs: 900000, maxAllowed: 5 },
        options?.pepperConfig
      )
    );

    const result = await checkRateLimitSequential(dimensions, options);
    if (!result.allowed) {
      return { allowed: false, response: buildRateLimitResponse(result), result };
    }
    return { allowed: true, result };
  } catch (err: unknown) {
    return {
      allowed: false,
      response: buildRateLimitResponse({
        status: 'REDIS_UNAVAILABLE',
        allowed: false,
        dimension: 'pepper_config',
        remaining: 0,
        limit: 0,
        resetMs: 30000,
        retryAfterSeconds: 30,
        isLocked: false,
        error: `Pepper configuration error: ${err instanceof Error ? err.message : String(err)}`
      })
    };
  }
}

/**
 * GET /api/auth/verify-email
 * Verification polling.
 * Dimensions:
 * - IP (Dual-Pepper aware): 60 polls / 1m
 */
export async function checkEmailVerifyPollRateLimit(
  request: Request,
  options?: AuthRateLimiterOptions
): Promise<AuthRateLimitCheckResult> {
  try {
    const ipInfo = extractTrustedClientIp(request);
    const dimensions: RateLimitDimension[] = buildIpDimensions(
      ipInfo.ip,
      'ip_verify_poll',
      { windowMs: 60000, maxAllowed: 60 },
      options?.pepperConfig
    );

    const result = await checkRateLimitSequential(dimensions, options);
    if (!result.allowed) {
      return { allowed: false, response: buildRateLimitResponse(result), result };
    }
    return { allowed: true, result };
  } catch (err: unknown) {
    return {
      allowed: false,
      response: buildRateLimitResponse({
        status: 'REDIS_UNAVAILABLE',
        allowed: false,
        dimension: 'pepper_config',
        remaining: 0,
        limit: 0,
        resetMs: 30000,
        retryAfterSeconds: 30,
        isLocked: false,
        error: `Pepper configuration error: ${err instanceof Error ? err.message : String(err)}`
      })
    };
  }
}

/**
 * GET /api/user/sessions
 * Active sessions list for authenticated user.
 * Dimensions:
 * - User UID: 30 requests / 1m
 * - IP (Dual-Pepper aware): 60 requests / 1m
 */
export async function checkUserSessionsListRateLimit(
  request: Request,
  uid: string,
  options?: AuthRateLimiterOptions
): Promise<AuthRateLimitCheckResult> {
  try {
    const ipInfo = extractTrustedClientIp(request);
    const dimensions: RateLimitDimension[] = [
      {
        name: 'user_sessions_list',
        identifier: hashAccountIdentifier(uid),
        windowMs: 60000, // 1 minute
        maxAllowed: 30
      },
      ...buildIpDimensions(
        ipInfo.ip,
        'ip_sessions_list',
        { windowMs: 60000, maxAllowed: 60 },
        options?.pepperConfig
      )
    ];

    const result = await checkRateLimitSequential(dimensions, options);
    if (!result.allowed) {
      return { allowed: false, response: buildRateLimitResponse(result), result };
    }
    return { allowed: true, result };
  } catch (err: unknown) {
    return {
      allowed: false,
      response: buildRateLimitResponse({
        status: 'REDIS_UNAVAILABLE',
        allowed: false,
        dimension: 'pepper_config',
        remaining: 0,
        limit: 0,
        resetMs: 30000,
        retryAfterSeconds: 30,
        isLocked: false,
        error: `Pepper configuration error: ${err instanceof Error ? err.message : String(err)}`
      })
    };
  }
}

/**
 * POST /api/user/sessions
 * Session revocation.
 * Dimensions:
 * - User UID: 10 revocations / 5m
 * - IP (Dual-Pepper aware): 20 revocations / 5m
 */
export async function checkUserSessionRevokeRateLimit(
  request: Request,
  uid: string,
  options?: AuthRateLimiterOptions
): Promise<AuthRateLimitCheckResult> {
  try {
    const ipInfo = extractTrustedClientIp(request);
    const dimensions: RateLimitDimension[] = [
      {
        name: 'user_session_revoke',
        identifier: hashAccountIdentifier(uid),
        windowMs: 300000, // 5 minutes
        maxAllowed: 10
      },
      ...buildIpDimensions(
        ipInfo.ip,
        'ip_session_revoke',
        { windowMs: 300000, maxAllowed: 20 },
        options?.pepperConfig
      )
    ];

    const result = await checkRateLimitSequential(dimensions, options);
    if (!result.allowed) {
      return { allowed: false, response: buildRateLimitResponse(result), result };
    }
    return { allowed: true, result };
  } catch (err: unknown) {
    return {
      allowed: false,
      response: buildRateLimitResponse({
        status: 'REDIS_UNAVAILABLE',
        allowed: false,
        dimension: 'pepper_config',
        remaining: 0,
        limit: 0,
        resetMs: 30000,
        retryAfterSeconds: 30,
        isLocked: false,
        error: `Pepper configuration error: ${err instanceof Error ? err.message : String(err)}`
      })
    };
  }
}
