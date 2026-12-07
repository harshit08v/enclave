import { NextResponse } from 'next/server';
import {
  requestPasswordResetTokenAsync,
  validatePasswordResetTokenAsync,
  completePasswordResetAsync
} from '@/lib/serverUserStore';
import {
  sendBrevoEmail,
  renderPasswordResetEmail,
  getAppBaseUrl
} from '@/lib/serverEmail';
import { extractTrustedClientIp } from '@/lib/trustedClientIp';
import {
  checkPasswordResetRequestRateLimit,
  checkPasswordResetVerifyRateLimit,
  checkPasswordResetSubmitRateLimit
} from '@/lib/authRateLimiter';

export const runtime = 'nodejs';

/**
 * POST /api/auth/reset-password
 * Handles:
 * - action: 'request' -> Initiates password reset & dispatches Brevo transactional email
 * - action: 'verify'  -> Validates token without consuming it
 * - action: 'reset'   -> Atomically updates password and invalidates single-use token
 * Protected by multi-dimensional Redis-backed rate limiting.
 */
export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => null);
    const { action, email, token, newPassword } = body || {};

    const clientIp = extractTrustedClientIp(request).ip;

    // 1. ACTION: REQUEST RESET
    if (action === 'request') {
      const rateCheck = await checkPasswordResetRequestRateLimit(
        request,
        typeof email === 'string' ? email : undefined
      );
      if (!rateCheck.allowed && rateCheck.response) {
        return rateCheck.response;
      }

      if (!email || typeof email !== 'string' || !email.includes('@')) {
        return NextResponse.json({
          success: true,
          message: 'If an account exists with this email address, a password reset link has been dispatched to your inbox.',
          cooldownSeconds: 60
        });
      }

      const resetReq = await requestPasswordResetTokenAsync(email, clientIp);

      if (!resetReq.success) {
        // Cooldown or limits exceeded on a known account
        return NextResponse.json(
          {
            success: false,
            error: resetReq.error || resetReq.message,
            cooldownSeconds: resetReq.cooldownSeconds
          },
          { status: 429 }
        );
      }

      // If account exists and token was issued, dispatch Brevo transactional email
      if (resetReq.rawToken && resetReq.user) {
        const baseUrl = getAppBaseUrl(request);
        const resetUrl = `${baseUrl}/reset-password?token=${encodeURIComponent(resetReq.rawToken)}`;

        const { html, text } = renderPasswordResetEmail({
          recipientName: resetReq.user.displayName,
          resetUrl,
          expiresInMinutes: 20,
          baseUrl
        });

        const emailResult = await sendBrevoEmail({
          to: [{ email: resetReq.user.email, name: resetReq.user.displayName }],
          subject: 'Reset your ENCLAVE password',
          htmlContent: html,
          textContent: text
        });

        if (!emailResult.success) {
          console.error('[ENCLAVE RESET PASSWORD] Brevo delivery failed:', emailResult.error);
          return NextResponse.json(
            {
              success: false,
              error: 'Failed to deliver password reset email. Please try again later.'
            },
            { status: 502 }
          );
        }
      }

      // Return enumeration-safe generic response
      return NextResponse.json({
        success: true,
        message: resetReq.message,
        cooldownSeconds: 60
      });
    }

    // 2. ACTION: VERIFY TOKEN
    if (action === 'verify') {
      const rateCheck = await checkPasswordResetVerifyRateLimit(request);
      if (!rateCheck.allowed && rateCheck.response) {
        return rateCheck.response;
      }

      if (!token || typeof token !== 'string') {
        return NextResponse.json({ valid: false, error: 'Verification token is required.' }, { status: 400 });
      }

      const valResult = await validatePasswordResetTokenAsync(token, clientIp);
      if (!valResult.valid) {
        return NextResponse.json({ valid: false, error: valResult.error }, { status: 400 });
      }

      return NextResponse.json({
        success: true,
        valid: true,
        email: valResult.email
      });
    }

    // 3. ACTION: RESET PASSWORD
    if (action === 'reset') {
      const rateCheck = await checkPasswordResetSubmitRateLimit(
        request,
        typeof token === 'string' ? token : undefined
      );
      if (!rateCheck.allowed && rateCheck.response) {
        return rateCheck.response;
      }

      if (!token || typeof token !== 'string') {
        return NextResponse.json({ error: 'Reset token is required.' }, { status: 400 });
      }

      if (!newPassword || typeof newPassword !== 'string' || newPassword.length < 8) {
        return NextResponse.json(
          { error: 'Password must be at least 8 characters long.' },
          { status: 400 }
        );
      }

      const compResult = await completePasswordResetAsync({
        rawToken: token,
        newPassword,
        ip: clientIp
      });

      if (!compResult.success) {
        return NextResponse.json({ error: compResult.error }, { status: 400 });
      }

      return NextResponse.json({
        success: true,
        message: 'Password has been successfully updated. You may now sign in.'
      });
    }

    return NextResponse.json({ error: 'Unsupported password reset action.' }, { status: 400 });
  } catch {
    return NextResponse.json({ error: 'Malformed request payload.' }, { status: 400 });
  }
}
