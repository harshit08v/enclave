import { after, NextResponse } from 'next/server';
import { authenticateServerUserAsync } from '@/lib/serverUserStore';
import { extractTrustedClientIp } from '@/lib/trustedClientIp';
import { checkLoginRateLimit } from '@/lib/authRateLimiter';

export const runtime = 'nodejs';

function scheduleAfterResponse(task: () => Promise<unknown>): void {
  try {
    after(async () => {
      try {
        await task();
      } catch {
        // Non-blocking background persistence/audit errors must not affect login response
      }
    });
  } catch {
    void task().catch(() => {});
  }
}

/**
 * POST /api/auth/login
 * Authoritative server-side password authentication.
 * Protected by multi-dimensional Redis-backed rate limiting (Account + IP).
 * Rejects unverified accounts with HTTP 403 and requiresVerification: true.
 */
export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => null);
    const { email, password } = body || {};

    // 1. Multi-Dimensional Rate Limit Check (Account + IP)
    const rateCheck = await checkLoginRateLimit(request, typeof email === 'string' ? email : undefined);
    if (!rateCheck.allowed && rateCheck.response) {
      return rateCheck.response;
    }

    if (!email || typeof email !== 'string' || !email.includes('@')) {
      return NextResponse.json({ error: 'A valid email address is required.' }, { status: 400 });
    }

    if (!password || typeof password !== 'string') {
      return NextResponse.json({ error: 'Password is required.' }, { status: 400 });
    }

    const clientIp = extractTrustedClientIp(request).ip;

    const authResult = await authenticateServerUserAsync({
      email: email.trim(),
      password,
      ip: clientIp,
      deferBackground: scheduleAfterResponse
    });

    if (!authResult.success) {
      // If blocked specifically due to unverified email
      if (authResult.requiresVerification) {
        return NextResponse.json(
          {
            error: authResult.error || 'This email address has not been verified yet.',
            requiresVerification: true,
            email: authResult.user?.email || email.trim(),
            userId: authResult.user?.id
          },
          { status: 403 }
        );
      }

      // Invalid credentials
      return NextResponse.json(
        { error: authResult.error || 'Invalid email address or password.' },
        { status: 401 }
      );
    }

    return NextResponse.json({
      success: true,
      user: authResult.user
    });
  } catch {
    return NextResponse.json({ error: 'Malformed login request.' }, { status: 400 });
  }
}
