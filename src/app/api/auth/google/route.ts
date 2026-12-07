import { after, NextResponse } from 'next/server';
import { verifyFirebaseIdToken, extractBearerToken } from '@/lib/serverAuth';
import { getAccountAdminStoreAdapter } from '@/lib/serverAccountAdminAdapter';
import { recordAuditEventAsync } from '@/lib/serverAuditStore';
import { extractTrustedClientIp } from '@/lib/trustedClientIp';
import { checkGoogleAuthRateLimit } from '@/lib/authRateLimiter';
import type { ServerUserRecord } from '@/lib/serverUserStore';

function scheduleAfterResponse(task: () => Promise<unknown>): void {
  try {
    after(async () => {
      try {
        await task();
      } catch {
        // Non-blocking background persistence/audit errors must not fail auth
      }
    });
  } catch {
    // Fallback when invoked outside a Next.js request context (e.g. direct unit tests)
    void task().catch(() => {});
  }
}

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/auth/google
 * Authoritatively verifies a Google Firebase ID token and registers/synchronizes
 * the Google user in the server account store so they are fully tracked and visible
 * in the admin panel and across all system operations.
 * Protected by multi-dimensional Redis-backed rate limiting (UID + IP).
 */
export async function POST(request: Request) {
  // Initial IP rate check before token verification
  const initialRateCheck = await checkGoogleAuthRateLimit(request);
  if (!initialRateCheck.allowed && initialRateCheck.response) {
    return initialRateCheck.response;
  }

  try {
    let token = extractBearerToken(request);
    let bodyPayload: { idToken?: string; displayName?: string; photoURL?: string } = {};

    try {
      bodyPayload = await request.json();
    } catch {
      // Body may be empty if token is strictly in Authorization header
    }

    if (!token && bodyPayload.idToken) {
      token = bodyPayload.idToken.trim();
    }

    if (!token) {
      return NextResponse.json(
        { error: 'Authentication required. No Google ID token provided.' },
        { status: 401 }
      );
    }

    const verifyResult = await verifyFirebaseIdToken(token);
    if (!verifyResult.success || !verifyResult.decoded) {
      return NextResponse.json(
        { error: verifyResult.error || 'Invalid Google authentication token.' },
        { status: 401 }
      );
    }

    const decoded = verifyResult.decoded;
    const uid = decoded.uid;
    const email = (decoded.email || '').trim().toLowerCase();

    if (!email) {
      return NextResponse.json(
        { error: 'Google account must have an associated email address.' },
        { status: 400 }
      );
    }

    const clientIp = extractTrustedClientIp(request).ip;
    const adapter = getAccountAdminStoreAdapter();
    const now = Date.now();

    // Run UID-only rate limit check concurrently with read-only user lookups (IP already checked above)
    const [uidRateCheck, userByEmail, userById] = await Promise.all([
      checkGoogleAuthRateLimit(request, uid, { skipIp: true }),
      Promise.resolve(adapter.getUserByEmail(email)),
      Promise.resolve(adapter.getUserById(uid))
    ]);

    if (!uidRateCheck.allowed && uidRateCheck.response) {
      return uidRateCheck.response;
    }

    const existingUser = userByEmail || userById;

    const resolvedDisplayName =
      bodyPayload.displayName ||
      (decoded as any).name ||
      (decoded as any).displayName ||
      email.split('@')[0] ||
      'Google User';

    const resolvedAvatarUrl =
      bodyPayload.photoURL ||
      (decoded as any).picture ||
      undefined;

    let userRecord: ServerUserRecord;
    let needsImmediateSave = true;

    if (existingUser) {
      const nextDisplayName = existingUser.displayName || resolvedDisplayName;
      const nextAvatarUrl = existingUser.avatarUrl || resolvedAvatarUrl;
      const profileUnchanged =
        existingUser.isVerified &&
        existingUser.provider === 'google.com' &&
        existingUser.displayName === nextDisplayName &&
        existingUser.avatarUrl === nextAvatarUrl;

      // Update existing user with Google sync & new login timestamp
      userRecord = {
        ...existingUser,
        lastLoginAt: now,
        isVerified: true, // Google accounts are verified
        verifiedAt: existingUser.verifiedAt || now,
        displayName: nextDisplayName,
        avatarUrl: nextAvatarUrl,
        provider: 'google.com'
      };
      if (profileUnchanged) {
        needsImmediateSave = false;
      } else {
        await Promise.resolve(adapter.saveUser(userRecord));
      }
    } else {
      // Register new Google account
      userRecord = {
        id: uid,
        email,
        displayName: resolvedDisplayName,
        avatarSeed: email || uid,
        avatarUrl: resolvedAvatarUrl,
        isVerified: true,
        createdAt: now,
        verifiedAt: now,
        lastLoginAt: now,
        provider: 'google.com'
      };
      await Promise.resolve(adapter.saveUser(userRecord));
    }

    const userAgent = request.headers.get('user-agent') || 'Unknown';
    scheduleAfterResponse(async () => {
      if (!needsImmediateSave) {
        await Promise.resolve(adapter.saveUser(userRecord));
      }
      await recordAuditEventAsync({
        adminUser: 'system',
        action: existingUser ? 'USER_LOGIN_GOOGLE' : 'USER_REGISTER_GOOGLE',
        target: userRecord.id,
        status: 'SUCCESS',
        ip: clientIp,
        metadata: {
          email,
          provider: 'google.com',
          authMethod: 'firebase_google_oauth',
          userAgent
        }
      });
    });

    return NextResponse.json({
      success: true,
      user: {
        id: userRecord.id,
        email: userRecord.email,
        displayName: userRecord.displayName,
        avatarSeed: userRecord.avatarSeed,
        avatarUrl: userRecord.avatarUrl,
        isVerified: userRecord.isVerified,
        createdAt: userRecord.createdAt,
        lastLoginAt: userRecord.lastLoginAt,
        provider: 'google.com'
      }
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Google authentication sync failed.';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
