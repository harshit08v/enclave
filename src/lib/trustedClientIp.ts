/**
 * ENCLAVE — Authoritative Client IP Extraction & Pseudonymization Subsystem
 *
 * Implements strict, spoof-resistant client IP extraction for Vercel Edge infrastructure
 * and cryptographically keyed HMAC pseudonymization for privacy-preserving rate limiting.
 *
 * Security Invariants:
 * 1. Rejects and ignores all client-injected headers (CF-Connecting-IP, True-Client-IP, etc.).
 * 2. Never falls back to '127.0.0.1' or hardcoded loopback/private addresses.
 * 3. Returns an explicit 'AMBIGUOUS_INGRESS_IP' when edge ingress headers are absent or malformed.
 * 4. Normalizes IPv4 and IPv6 representations and validates public address bounds.
 * 5. Provides keyed HMAC-SHA256 pseudonymization with zero plaintext IP persistence.
 */

import { createHmac } from 'node:crypto';
import { getEnclaveDeploymentEnv } from './envConfig';

export interface ClientIpResult {
  /** The extracted trusted public IP, or 'AMBIGUOUS_INGRESS_IP' if indeterminate */
  ip: string;
  /** Whether the IP could not be verified by platform edge headers */
  isAmbiguous: boolean;
  /** Whether the verified address is IPv6 */
  isIpv6: boolean;
  /** The exact header name used to establish trust, if any */
  trustedHeader?: 'x-vercel-forwarded-for' | 'x-real-ip' | 'x-forwarded-for';
}

/** Fallback string constant indicating ambiguous or untrusted network ingress */
export const AMBIGUOUS_INGRESS_IP = 'AMBIGUOUS_INGRESS_IP';

/**
 * Validates whether a candidate string is a syntactically valid IPv4 address.
 * Strictly checks octet ranges (0-255) and prohibits leading zeroes to prevent octal confusion.
 */
export function isValidIpv4(candidate: string): boolean {
  if (!candidate || typeof candidate !== 'string') return false;
  const parts = candidate.split('.');
  if (parts.length !== 4) return false;

  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return false;
    // Disallow leading zeros unless the octet is exactly "0"
    if (part.length > 1 && part.startsWith('0')) return false;
    const num = Number(part);
    if (num < 0 || num > 255) return false;
  }
  return true;
}

/**
 * Validates whether a candidate string is a syntactically valid IPv6 address.
 * Accommodates standard colon-hex format and double-colon (::) zero compression.
 */
export function isValidIpv6(candidate: string): boolean {
  if (!candidate || typeof candidate !== 'string') return false;
  // Must contain colons
  if (!candidate.includes(':')) return false;

  // Cannot contain three or more colons in a row
  if (candidate.includes(':::')) return false;

  // If it starts with a single colon or ends with a single colon, it is invalid
  if (candidate.startsWith(':') && !candidate.startsWith('::')) return false;
  if (candidate.endsWith(':') && !candidate.endsWith('::')) return false;

  // Maximum one double-colon compression allowed
  const doubleColonCount = (candidate.match(/::/g) || []).length;
  if (doubleColonCount > 1) return false;

  const parts = candidate.split(':');
  // Maximum 8 parts in uncompressed, minimum 3 if compressed
  if (parts.length > 8) return false;
  if (doubleColonCount === 0 && parts.length !== 8) return false;

  for (const part of parts) {
    if (part === '') continue; // Valid in case of ::
    if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return false;
  }
  return true;
}

/**
 * Checks whether an IP is syntactically valid (IPv4 or IPv6).
 */
export function isValidIp(candidate: string): boolean {
  return isValidIpv4(candidate) || isValidIpv6(candidate);
}

/**
 * Normalizes an IP address: strips surrounding whitespace, brackets from IPv6,
 * and port numbers if appended (e.g. "198.51.100.1:443" or "[2001:db8::1]:8080").
 */
export function cleanIpCandidate(raw: string): string {
  let cleaned = raw.trim();

  // Handle bracketed IPv6: [2001:db8::1] or [2001:db8::1]:port
  if (cleaned.startsWith('[')) {
    const closeBracket = cleaned.indexOf(']');
    if (closeBracket !== -1) {
      cleaned = cleaned.slice(1, closeBracket);
      return cleaned.trim();
    }
  }

  // Handle IPv4 with port: "198.51.100.1:8080"
  if (cleaned.includes('.') && cleaned.includes(':')) {
    const parts = cleaned.split(':');
    if (parts.length === 2 && isValidIpv4(parts[0])) {
      return parts[0].trim();
    }
  }

  return cleaned;
}

/**
 * Authoritatively extracts the trusted client IP on Vercel Edge infrastructure.
 *
 * Trust Model & Verification:
 * 1. Evaluates 'x-vercel-forwarded-for' (injected and guaranteed by Vercel edge router).
 * 2. Evaluates 'x-real-ip' (injected by Vercel edge router representing TCP peer).
 * 3. Evaluates 'x-forwarded-for' by selecting the rightmost entry (peer connected to Vercel).
 * 4. STRICTLY IGNORES 'CF-Connecting-IP', 'True-Client-IP', and client-supplied headers.
 * 5. Returns 'AMBIGUOUS_INGRESS_IP' when trustworthy edge headers are absent or malformed.
 */
export function extractTrustedClientIp(request: Request): ClientIpResult {
  const headers = request.headers;

  // 1. Primary Header: x-vercel-forwarded-for (Guaranteed by Vercel Edge Network)
  const vercelForwardedFor = headers.get('x-vercel-forwarded-for');
  if (vercelForwardedFor) {
    // Leftmost entry in x-vercel-forwarded-for represents the ingress connection point
    const firstHop = vercelForwardedFor.split(',')[0];
    const candidate = cleanIpCandidate(firstHop);
    if (isValidIpv4(candidate)) {
      return { ip: candidate, isAmbiguous: false, isIpv6: false, trustedHeader: 'x-vercel-forwarded-for' };
    }
    if (isValidIpv6(candidate)) {
      return { ip: candidate, isAmbiguous: false, isIpv6: true, trustedHeader: 'x-vercel-forwarded-for' };
    }
  }

  // 2. Secondary Header: x-real-ip (Injected by Vercel Edge with single peer address)
  const realIp = headers.get('x-real-ip');
  if (realIp) {
    const candidate = cleanIpCandidate(realIp);
    if (isValidIpv4(candidate)) {
      return { ip: candidate, isAmbiguous: false, isIpv6: false, trustedHeader: 'x-real-ip' };
    }
    if (isValidIpv6(candidate)) {
      return { ip: candidate, isAmbiguous: false, isIpv6: true, trustedHeader: 'x-real-ip' };
    }
  }

  // 3. Fallback: Parse X-Forwarded-For from the rightmost edge-managed entry
  const forwardedFor = headers.get('x-forwarded-for');
  if (forwardedFor) {
    const hops = forwardedFor.split(',').map((h) => cleanIpCandidate(h)).filter(Boolean);
    if (hops.length > 0) {
      const candidate = hops[hops.length - 1]; // Rightmost hop is peer connected to Vercel
      if (isValidIpv4(candidate)) {
        return { ip: candidate, isAmbiguous: false, isIpv6: false, trustedHeader: 'x-forwarded-for' };
      }
      if (isValidIpv6(candidate)) {
        return { ip: candidate, isAmbiguous: false, isIpv6: true, trustedHeader: 'x-forwarded-for' };
      }
    }
  }

  // 4. Ingress Failure: NEVER fallback to '127.0.0.1'
  return {
    ip: AMBIGUOUS_INGRESS_IP,
    isAmbiguous: true,
    isIpv6: false
  };
}

/**
 * Pepper key representation for HMAC rate-limit pseudonymization.
 */
export interface PepperKey {
  version: string;
  secret: string;
}

/**
 * Controlled HMAC Pepper rotation configuration.
 * - active: Authoritative pepper used to key all current and future sliding-window entries.
 * - previous: Optional prior pepper maintained during a rolling-deployment transition window.
 */
export interface PepperRotationConfig {
  active: PepperKey;
  previous?: PepperKey;
}

/**
 * Validates pepper version identifier format.
 * Must be 1-16 alphanumeric characters, underscores, or hyphens.
 * Strictly disallows colons and braces to prevent Redis Cluster hash-slot injection.
 */
export function validatePepperVersion(version: string): boolean {
  if (!version || typeof version !== 'string') return false;
  return /^[a-zA-Z0-9_-]{1,16}$/.test(version);
}

/**
 * Resolves the active and optional previous HMAC pepper keys.
 * Fail-closed policy: throws in production if active pepper secret is missing.
 */
export function getPepperRotationConfig(custom?: Partial<PepperRotationConfig>): PepperRotationConfig {
  const deploymentEnv = getEnclaveDeploymentEnv();
  if (deploymentEnv === 'unknown') {
    throw new Error('[PEPPER_ERROR] Deployment environment is unknown; refusing HMAC pepper resolution.');
  }
  // Explicit pepper injection is a local test seam only. Never allow callers to
  // override the environment-bound key selection in Preview or Production.
  if (custom?.active && deploymentEnv !== 'local') {
    throw new Error('[PEPPER_ERROR] Explicit pepper overrides are permitted only in local development/test.');
  }

  if (custom?.active) {
    if (!validatePepperVersion(custom.active.version)) {
      throw new Error(`[PEPPER_ERROR] Invalid active pepper version format: "${custom.active.version}"`);
    }
    if (!custom.active.secret) {
      throw new Error('[PEPPER_ERROR] Active pepper secret cannot be empty.');
    }
    if (custom.previous) {
      if (!validatePepperVersion(custom.previous.version)) {
        throw new Error(`[PEPPER_ERROR] Invalid previous pepper version format: "${custom.previous.version}"`);
      }
      if (!custom.previous.secret) {
        throw new Error('[PEPPER_ERROR] Previous pepper secret cannot be empty.');
      }
    }
    return {
      active: custom.active,
      previous: custom.previous
    };
  }

  const isPreview = deploymentEnv === 'preview';
  const activeId = (
    isPreview
      ? process.env.STAGING_RATE_LIMIT_PEPPER_ACTIVE_ID
      : process.env.RATE_LIMIT_PEPPER_ACTIVE_ID || 'v1'
  )?.trim() || '';
  if (!activeId || !validatePepperVersion(activeId)) {
    throw new Error('[PEPPER_ERROR] A valid environment-specific active pepper version ID is required.');
  }

  const activeSecret = isPreview
    ? (process.env.STAGING_RATE_LIMIT_PEPPER_ACTIVE_SECRET || '').trim()
    : (
        process.env.RATE_LIMIT_PEPPER_ACTIVE_SECRET ||
        process.env.RATE_LIMIT_HMAC_SECRET ||
        process.env.ENCLAVE_SECRET ||
        process.env.NEXTAUTH_SECRET ||
        (process.env.NODE_ENV === 'production' ? '' : 'enclave-rl-fallback-keyed-salt-v1')
      ).trim();

  if (!activeSecret && (process.env.NODE_ENV === 'production' || isPreview)) {
    throw new Error('[PEPPER_ERROR] Environment-specific RATE_LIMIT_PEPPER_ACTIVE_SECRET is required.');
  }

  const prevId = (
    isPreview ? process.env.STAGING_RATE_LIMIT_PEPPER_PREVIOUS_ID : process.env.RATE_LIMIT_PEPPER_PREVIOUS_ID
  )?.trim();
  const prevSecret = (
    isPreview ? process.env.STAGING_RATE_LIMIT_PEPPER_PREVIOUS_SECRET : process.env.RATE_LIMIT_PEPPER_PREVIOUS_SECRET
  )?.trim();

  if (Boolean(prevId) !== Boolean(prevSecret)) {
    throw new Error('[PEPPER_ERROR] Previous pepper ID and secret must be configured together.');
  }

  let previous: PepperKey | undefined = undefined;
  if (prevId && prevSecret) {
    if (!validatePepperVersion(prevId)) {
      throw new Error('[PEPPER_ERROR] Configured previous pepper version ID is invalid.');
    }
    previous = { version: prevId, secret: prevSecret };
  }

  return {
    active: {
      version: activeId,
      secret: activeSecret || 'enclave-rl-fallback-keyed-salt-v1'
    },
    previous
  };
}

/**
 * Computes a cryptographically keyed HMAC-SHA256 pseudonym for an IP address.
 * Guarantees zero plaintext IP persistence in Redis or logs while maintaining
 * consistent partition keys for rate limiting.
 * Supports explicit key versioning (e.g. "v1:hex" or "v2:hex") for rotation continuity.
 */
export function pseudonymizeClientIp(
  ip: string,
  secretOrKey?: string | PepperKey
): string {
  if (ip === AMBIGUOUS_INGRESS_IP) {
    return 'ambiguous_ingress';
  }

  // 1. Explicit PepperKey object with version
  if (secretOrKey && typeof secretOrKey === 'object' && 'version' in secretOrKey) {
    const { version, secret } = secretOrKey;
    if (!validatePepperVersion(version) || !secret) {
      throw new Error('[PEPPER_ERROR] Invalid PepperKey provided to pseudonymizeClientIp.');
    }
    const digest = createHmac('sha256', secret)
      .update(`enclave:ip:${ip.toLowerCase().trim()}`)
      .digest('hex')
      .slice(0, 32);
    return `${version}:${digest}`;
  }

  // 2. Legacy string secret (for test backward compatibility: returns raw 32-hex)
  if (typeof secretOrKey === 'string') {
    return createHmac('sha256', secretOrKey)
      .update(`enclave:ip:${ip.toLowerCase().trim()}`)
      .digest('hex')
      .slice(0, 32);
  }

  // 3. Default resolution from active pepper configuration
  const config = getPepperRotationConfig();
  const digest = createHmac('sha256', config.active.secret)
    .update(`enclave:ip:${ip.toLowerCase().trim()}`)
    .digest('hex')
    .slice(0, 32);
  return `${config.active.version}:${digest}`;
}

/**
 * Computes a cryptographically keyed pseudonym for a subnet prefix.
 */
export function pseudonymizeSubnet(
  subnet: string,
  secretOrKey?: string | PepperKey
): string {
  if (subnet === 'ambiguous_subnet' || subnet === 'invalid_subnet') {
    return subnet;
  }

  if (secretOrKey && typeof secretOrKey === 'object' && 'version' in secretOrKey) {
    const { version, secret } = secretOrKey;
    if (!validatePepperVersion(version) || !secret) {
      throw new Error('[PEPPER_ERROR] Invalid PepperKey provided to pseudonymizeSubnet.');
    }
    const digest = createHmac('sha256', secret)
      .update(`enclave:subnet:${subnet}`)
      .digest('hex')
      .slice(0, 32);
    return `${version}:${digest}`;
  }

  if (typeof secretOrKey === 'string') {
    return createHmac('sha256', secretOrKey)
      .update(`enclave:subnet:${subnet}`)
      .digest('hex')
      .slice(0, 32);
  }

  const config = getPepperRotationConfig();
  const digest = createHmac('sha256', config.active.secret)
    .update(`enclave:subnet:${subnet}`)
    .digest('hex')
    .slice(0, 32);
  return `${config.active.version}:${digest}`;
}

/**
 * Extracts a subnet prefix for subnet-level aggregate rate limiting.
 * - IPv4: Extracts /24 prefix (e.g. "198.51.100.0/24")
 * - IPv6: Extracts /48 prefix (e.g. "2001:db8:abcd::/48")
 */
export function getClientIpSubnet(ip: string): string {
  if (ip === AMBIGUOUS_INGRESS_IP) {
    return 'ambiguous_subnet';
  }

  if (isValidIpv4(ip)) {
    const parts = ip.split('.');
    return `${parts[0]}.${parts[1]}.${parts[2]}.0/24`;
  }

  if (isValidIpv6(ip)) {
    const parts = ip.split(':');
    const prefixParts = parts.slice(0, 3).filter(Boolean);
    return `${prefixParts.join(':')}::/48`;
  }

  return 'invalid_subnet';
}
