/**
 * ENCLAVE — Trusted Client IP & Pseudonymization Unit Test Suite
 *
 * Verifies:
 * 1. Strict IPv4 syntax validation (disallowing leading zeroes, range 0-255).
 * 2. Strict IPv6 syntax validation (standard, compressed ::, hex bounds).
 * 3. Port stripping on IPv4 and IPv6 bracketed notations.
 * 4. Header evaluation priority: x-vercel-forwarded-for > x-real-ip > x-forwarded-for.
 * 5. Complete rejection of spoofed CF-Connecting-IP and True-Client-IP headers.
 * 6. Rightmost hop selection on standard x-forwarded-for header.
 * 7. Ambiguous ingress fallback policy (never falling back to 127.0.0.1).
 * 8. Cryptographically keyed HMAC IP pseudonymization consistency and secret isolation.
 * 9. Subnet prefix extraction for IPv4 (/24) and IPv6 (/48).
 */

import assert from 'node:assert';
import {
  isValidIpv4,
  isValidIpv6,
  isValidIp,
  cleanIpCandidate,
  extractTrustedClientIp,
  pseudonymizeClientIp,
  getClientIpSubnet,
  AMBIGUOUS_INGRESS_IP
} from '../src/lib/trustedClientIp.ts';

export async function runTrustedClientIpTests() {
  console.log('\n--- Running Trusted Client IP & Pseudonymization Tests ---');

  // 1. IPv4 Validation
  console.log('Test 1: IPv4 Validation & Octal Rejection');
  assert.strictEqual(isValidIpv4('192.168.1.1'), true);
  assert.strictEqual(isValidIpv4('8.8.8.8'), true);
  assert.strictEqual(isValidIpv4('0.0.0.0'), true);
  assert.strictEqual(isValidIpv4('255.255.255.255'), true);
  assert.strictEqual(isValidIpv4('256.0.0.1'), false);
  assert.strictEqual(isValidIpv4('192.168.1'), false);
  assert.strictEqual(isValidIpv4('192.168.1.1.1'), false);
  assert.strictEqual(isValidIpv4('01.02.03.04'), false, 'Leading zero octets must be rejected (octal confusion)');
  assert.strictEqual(isValidIpv4('192.168.01.1'), false);
  assert.strictEqual(isValidIpv4('abc.def.ghi.jkl'), false);
  assert.strictEqual(isValidIpv4('192.168.1.1; DROP TABLE'), false);
  console.log('  ✔ IPv4 syntax and octal prevention verified');

  // 2. IPv6 Validation
  console.log('Test 2: IPv6 Validation & Format Checking');
  assert.strictEqual(isValidIpv6('2001:0db8:85a3:0000:0000:8a2e:0370:7334'), true);
  assert.strictEqual(isValidIpv6('2001:db8:85a3::8a2e:370:7334'), true);
  assert.strictEqual(isValidIpv6('::1'), true);
  assert.strictEqual(isValidIpv6('2001:db8::'), true);
  assert.strictEqual(isValidIpv6('::'), true);
  assert.strictEqual(isValidIpv6('2001:db8:::1'), false, 'Multiple :: in sequence rejected');
  assert.strictEqual(isValidIpv6('2001:db8::1::2'), false, 'Multiple :: compression rejected');
  assert.strictEqual(isValidIpv6('192.168.1.1'), false);
  assert.strictEqual(isValidIpv6('2001:xyz::1'), false);
  console.log('  ✔ IPv6 compression and bounds verified');

  // 3. Port & Bracket Cleaning
  console.log('Test 3: Port Stripping & Bracket Cleaning');
  assert.strictEqual(cleanIpCandidate('198.51.100.1:8080'), '198.51.100.1');
  assert.strictEqual(cleanIpCandidate('[2001:db8::1]:443'), '2001:db8::1');
  assert.strictEqual(cleanIpCandidate('[2001:db8::1]'), '2001:db8::1');
  assert.strictEqual(cleanIpCandidate('  203.0.113.19  '), '203.0.113.19');
  console.log('  ✔ Port stripping and bracket normalization verified');

  // 4. Ingress Header Priority: x-vercel-forwarded-for > x-real-ip > x-forwarded-for
  console.log('Test 4: Ingress Header Priority on Vercel');
  const req1 = new Request('https://enclave.vercel.app/api/auth/login', {
    headers: {
      'x-vercel-forwarded-for': '198.51.100.25',
      'x-real-ip': '203.0.113.50',
      'x-forwarded-for': '192.0.2.1, 192.0.2.2'
    }
  });
  const res1 = extractTrustedClientIp(req1);
  assert.strictEqual(res1.ip, '198.51.100.25');
  assert.strictEqual(res1.trustedHeader, 'x-vercel-forwarded-for');
  assert.strictEqual(res1.isAmbiguous, false);

  const req2 = new Request('https://enclave.vercel.app/api/auth/login', {
    headers: {
      'x-real-ip': '203.0.113.50',
      'x-forwarded-for': '192.0.2.1, 192.0.2.2'
    }
  });
  const res2 = extractTrustedClientIp(req2);
  assert.strictEqual(res2.ip, '203.0.113.50');
  assert.strictEqual(res2.trustedHeader, 'x-real-ip');

  // 5. Rightmost hop on x-forwarded-for
  console.log('Test 5: Rightmost Hop on X-Forwarded-For');
  const req3 = new Request('https://enclave.vercel.app/api/auth/login', {
    headers: {
      'x-forwarded-for': 'attacker.spoofed.ip, 198.51.100.99'
    }
  });
  const res3 = extractTrustedClientIp(req3);
  assert.strictEqual(res3.ip, '198.51.100.99');
  assert.strictEqual(res3.trustedHeader, 'x-forwarded-for');

  // 6. Complete Rejection of Spoofed CF-Connecting-IP & True-Client-IP
  console.log('Test 6: Spoofed CF-Connecting-IP & True-Client-IP Ignored');
  const req4 = new Request('https://enclave.vercel.app/api/auth/login', {
    headers: {
      'cf-connecting-ip': '8.8.8.8',
      'true-client-ip': '1.1.1.1'
    }
  });
  const res4 = extractTrustedClientIp(req4);
  assert.strictEqual(
    res4.ip,
    AMBIGUOUS_INGRESS_IP,
    'Client-injected CF-Connecting-IP must be ignored when no Vercel edge headers exist'
  );
  assert.strictEqual(res4.isAmbiguous, true);

  // 7. Ambiguous Ingress Behavior (No Loopback 127.0.0.1 Fallback)
  console.log('Test 7: Ambiguous Ingress & No 127.0.0.1 Fallback');
  const emptyReq = new Request('https://enclave.vercel.app/api/rooms', { headers: {} });
  const emptyRes = extractTrustedClientIp(emptyReq);
  assert.strictEqual(emptyRes.ip, AMBIGUOUS_INGRESS_IP);
  assert.strictEqual(emptyRes.isAmbiguous, true);
  assert.notStrictEqual(emptyRes.ip, '127.0.0.1', 'Must NEVER fall back to 127.0.0.1');

  // Malformed headers
  const malformedReq = new Request('https://enclave.vercel.app/api/rooms', {
    headers: { 'x-vercel-forwarded-for': 'not-an-ip-address' }
  });
  const malformedRes = extractTrustedClientIp(malformedReq);
  assert.strictEqual(malformedRes.ip, AMBIGUOUS_INGRESS_IP);
  assert.strictEqual(malformedRes.isAmbiguous, true);

  // 8. Keyed HMAC IP Pseudonymization
  console.log('Test 8: Keyed HMAC Pseudonymization');
  const secretA = 'secret-test-key-alpha-999';
  const secretB = 'secret-test-key-beta-888';
  const ip1 = '198.51.100.42';
  const ip2 = '198.51.100.43';

  const hash1A = pseudonymizeClientIp(ip1, secretA);
  const hash1A_repeat = pseudonymizeClientIp(ip1, secretA);
  const hash1B = pseudonymizeClientIp(ip1, secretB);
  const hash2A = pseudonymizeClientIp(ip2, secretA);

  assert.strictEqual(hash1A, hash1A_repeat, 'Deterministic HMAC for same IP and secret');
  assert.notStrictEqual(hash1A, hash1B, 'Different secret produces different pseudonym');
  assert.notStrictEqual(hash1A, hash2A, 'Different IPs produce different pseudonyms');
  assert.strictEqual(hash1A.length, 32, 'Pseudonym is 32-character compact hex string');
  assert.strictEqual(pseudonymizeClientIp(AMBIGUOUS_INGRESS_IP), 'ambiguous_ingress');

  // 9. Subnet Prefix Extraction
  console.log('Test 9: Subnet Prefix Extraction');
  assert.strictEqual(getClientIpSubnet('192.168.1.150'), '192.168.1.0/24');
  assert.strictEqual(getClientIpSubnet('10.20.30.40'), '10.20.30.0/24');
  assert.strictEqual(getClientIpSubnet('2001:0db8:85a3:0000:0000:8a2e:0370:7334'), '2001:0db8:85a3::/48');
  assert.strictEqual(getClientIpSubnet(AMBIGUOUS_INGRESS_IP), 'ambiguous_subnet');

  console.log('  ✔ All Trusted Client IP unit tests passed successfully!\n');
}

if (process.argv[1] && process.argv[1].includes('trustedClientIp')) {
  runTrustedClientIpTests().catch((err) => {
    console.error('❌ Test failure in trustedClientIp.test.ts:', err);
    process.exit(1);
  });
}
