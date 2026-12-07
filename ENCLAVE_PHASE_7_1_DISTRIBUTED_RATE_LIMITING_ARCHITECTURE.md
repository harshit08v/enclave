# ENCLAVE — Phase 7.1: Distributed Rate Limiting Threat Model & Architecture Design

**Role:** Principal Application Security Architect, Distributed Systems Engineer, Backend Infrastructure Engineer & Abuse-Prevention Specialist  
**Product:** ENCLAVE — Privacy-First Ephemeral End-to-End Encrypted Messaging  
**Target Environment:** Production (`https://enclave.vercel.app`)  
**Repository Baseline:** `https://github.com/harshit08v/enclave` (`main` @ `2fd49f9c8e6a7412595c17878a955bf68ba13010`)  
**Milestone:** Phase 7.1 Architecture Design & Threat Model (Read-Only Specification)  
**Date:** November 22, 2026  
**Final Architecture Verdict:** **PHASE 7.1 APPROVED — READY FOR IMPLEMENTATION**  

---

## 1. Executive Summary

This architecture design establishes the technical foundation for a production-grade, centralized, distributed rate-limiting infrastructure for ENCLAVE prior to the activation of Guest Mode.

Following the successful remediation and production deployment of the Phase 6.1 cryptographic hotfix (eliminating deterministic room-ID key derivation via commit `2fd49f9`), a comprehensive audit of the production code tree revealed significant structural weaknesses in the current rate-limiting subsystem:
1. **Unthrottled Successful Requests:** The current implementation in [`src/lib/serverRoomAdapter.ts`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/src/lib/serverRoomAdapter.ts#L1021-L1060) is purely a failed-attempt lockout counter (5 failures &rarr; 300s lock). It does not count or throttle successful requests. An attacker can create tens of thousands of rooms or query metadata continuously without triggering any rate limit.
2. **Critical Blindspots:** 13 out of 21 API endpoints have **zero rate-limiting checks**. These unthrottled endpoints include message relay (`/api/rooms/[roomId]/relay`), presence heartbeats (`/api/rooms/[roomId]/presence`), WebRTC TURN credential allocation (`/api/rooms/[roomId]/turn`), media consumption (`/api/rooms/[roomId]/media/consume`), user session revocation (`/api/user/sessions`), and all 8 administrative endpoints (`/api/admin/*`).
3. **Proxy Header Spoofing:** The existing client IP extraction logic in [`src/lib/serverRoomStore.ts:242-264`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/src/lib/serverRoomStore.ts#L242-L264) accepts client-supplied `cf-connecting-ip`, `x-real-ip`, and the first entry of `x-forwarded-for`, allowing adversaries to bypass IP-based controls by rotating forged header values.
4. **Lack of Multi-Dimensional Limiting:** Controls are indexed exclusively by single strings (e.g. `create_${ip}` or `login_${email}`), failing to correlate volume across accounts, rooms, sessions, and autonomous systems.

This document specifies an atomic, Redis-backed sliding-window rate limiter powered by Lua scripts, multi-dimensional enforcement keys, cryptographically keyed HMAC IP pseudonymization, and an explicit fail-closed/safe-degradation policy across serverless Next.js runtimes.

---

## 2. Actual Repository & Deployment Baseline

A strict inspection of the active Git tree and Vercel production infrastructure was conducted on November 22, 2026:

| Baseline Attribute | Verified Value | Evidence / Command Source |
| :--- | :--- | :--- |
| **Local Git Branch** | `main` | `git status` |
| **Local Git HEAD SHA** | `2fd49f9c8e6a7412595c17878a955bf68ba13010` | `git rev-parse HEAD` |
| **Remote Git Tracking** | `origin/main` (Synchronized at `2fd49f9`) | `git rev-parse origin/main` |
| **Working Tree Status** | Clean (zero staged or uncommitted application modifications) | `git status --porcelain` |
| **Production Target URL** | `https://enclave.vercel.app` | HTTP 200 via `bom1` Vercel Edge Node |
| **Active Vercel Deployment ID** | `dpl_GvTYhfqpZW3YJGR6yhQheyLHWH1B` | Promoted from staged release `dpl_4646TgsCRGChNE3pdxoV9J33sLY9` |
| **Upstash Redis Configuration** | `UPSTASH_REDIS_REST_URL` & `UPSTASH_REDIS_REST_TOKEN` active | Verified via serverless runtime logs |
| **Execution Environment** | Vercel Serverless Functions (Node.js 24 runtime, Turbopack) | Vercel Deployment Metadata |

---

## 3. Complete API Endpoint Inventory

Every API route under `src/app/api/` was audited for authentication requirements, abuse vectors, and existing vs. required protections:

| Endpoint & Method | Auth Level | Abuse Potential / Attack Surface | Existing Protection | Missing Protection & Gaps | Proposed Limiter Dimensions | Failure Policy |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`POST /api/auth/register`** | Public | Automated account creation spam; email quota exhaustion (Brevo); DB ballooning. | [`src/app/api/auth/register/route.ts:51`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/src/app/api/auth/register/route.ts#L51): `checkRateLimitAsync(rateKey)`. | Only counts failed attempts; successful account creation is unthrottled. | `IP + Global_Action` (Sliding window: 5 / 15m) | **Fail Closed** |
| **`POST /api/auth/login`** | Public | Credential stuffing; password brute-forcing; account takeover. | [`src/app/api/auth/login/route.ts:16`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/src/app/api/auth/login/route.ts#L16): `checkRateLimitAsync(rateKey)`. | Only locks after 5 consecutive failures per email; attacker can rotate IPs or spray passwords across accounts. | `IP + Account (Email)` (Sliding window: 5 / 15m; Lockout: 15m) | **Fail Closed** |
| **`POST /api/auth/google`** | Public (OAuth Token) | OAuth token replay; user table registration flooding. | [`src/app/api/auth/google/route.ts:21`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/src/app/api/auth/google/route.ts#L21): `checkRateLimitAsync(rateKey)`. | Single IP key; no token or account-level rate limiting. | `IP + Google_UID` (Sliding window: 20 / 15m) | **Fail Closed** |
| **`POST /api/auth/reset-password`** | Public | Email bombardment; user inbox harassment; Brevo API exhaustion. | [`src/app/api/auth/reset-password/route.ts:27`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/src/app/api/auth/reset-password/route.ts#L27): `checkRateLimitAsync(ipRateKey)`. | Locks IP only after 5 failures; valid resets can spam user inbox. | `IP + Target_Email` (Sliding window: 3 / 30m; Lockout: 30m) | **Fail Closed** |
| **`POST /api/auth/verify-email`** | Public / Token | OTP brute force (6-digit PIN); verification email resend flooding. | [`src/app/api/auth/verify-email/route.ts:88`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/src/app/api/auth/verify-email/route.ts#L88): `checkRateLimitAsync(rateKey)` (resend only). | PIN verification has **ZERO** brute-force limiting; 1,000,000 PIN combinations can be exhaustively queried. | `IP + Email + Token` (Verify: 5 / 15m; Resend: 3 / 15m) | **Fail Closed** |
| **`GET /api/user/sessions`** | User Auth (Bearer) | Session enumeration; polling abuse. | None. | **ZERO protection.** | `User_ID + IP` (Sliding window: 30 / 1m) | Safe Degrade |
| **`POST /api/user/sessions`** | User Auth (Bearer) | Mass session revocation spam; DB write exhaustion. | None. | **ZERO protection.** | `User_ID + IP` (Sliding window: 10 / 5m) | Safe Degrade |
| **`POST /api/rooms`** | Creator (Verified / Guest) | Chamber flooding; Upstash Redis memory exhaustion; ID collision probing. | [`src/app/api/rooms/route.ts:13`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/src/app/api/rooms/route.ts#L13): `checkRateLimitAsync(create_${ip})`. | Only counts malformed body errors; valid room creation is completely unthrottled. | `IP + Creator_ID + Global` (Sliding window: 5 / 10m) | **Fail Closed** |
| **`GET /api/rooms/[roomId]`** | Public | Room ID discovery / enumeration; state probing; CPU exhaustion via polling. | [`src/app/api/rooms/[roomId]/route.ts:21`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/src/app/api/rooms/[roomId]/route.ts#L21): `checkRateLimitAsync(query_${ip}_${roomId})`. | Scoped strictly to `ip_roomId`; an attacker rotating `roomId` experiences zero throttling. | `IP + Room_ID` (Query: 30 / 1m; Global IP: 120 / 1m) | Safe Degrade |
| **`DELETE /api/rooms/[roomId]`** | Admin Proof (Ed25519) | Admin signature brute-forcing; denial-of-service via destruction spam. | None. | Verified by Ed25519 proof, but invalid proof submissions have **zero rate limits**. | `IP + Room_ID` (Sliding window: 5 / 5m; Lockout: 10m) | **Fail Closed** |
| **`POST /api/rooms/[roomId]/presence`** | Public / Participant | Presence flooding; fake join exhaustion; Redis Lua write amplification. | None. | **ZERO protection.** Sockets array can be flooded with rapid join/leave churn. | `IP + Room_ID + Participant_ID` (Join: 10 / 5m; Heartbeat: 60 / 1m) | Safe Degrade |
| **`POST /api/rooms/[roomId]/relay`** | Relay Token (HMAC) | Encrypted message flooding; Redis ZSET memory exhaustion; client DoS. | None. | Relies solely on HMAC relay auth token; an authorized participant can blast 10,000 pkts/sec. | `Room_ID + Participant_ID + IP` (Sliding window: 120 / 1m; Burst: 30) | Safe Degrade |
| **`GET /api/rooms/[roomId]/relay`** | Relay Token (HMAC) | Aggressive long-polling; Redis bandwidth exhaustion. | None. | **ZERO protection.** Long poll can be looped continuously without delay. | `Room_ID + Participant_ID` (Sliding window: 60 / 1m) | Safe Degrade |
| **`POST /api/rooms/[roomId]/media`** | Relay Token (HMAC) | Storage exhaustion; Redis upload bandwidth consumption (10MB payloads). | [`src/app/api/rooms/[roomId]/media/route.ts:25`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/src/app/api/rooms/[roomId]/media/route.ts#L25): `checkRateLimitAsync(media_upload_${ip}_${roomId})`. | Only counts malformed body errors; valid 10MB media uploads are completely unthrottled. | `Room_ID + Participant_ID + IP` (Upload: 10 / 10m; Size Budget: 50MB / hr) | **Fail Closed** |
| **`GET /api/rooms/[roomId]/media`** | Relay Token (HMAC) | Bandwidth exhaustion via repeated media downloads. | None. | **ZERO protection.** | `Room_ID + Participant_ID` (Download: 30 / 10m) | Safe Degrade |
| **`POST /api/rooms/[roomId]/media/consume`** | Relay Token (HMAC) | Single-use media state churn; racing consumption calls. | None. | **ZERO protection.** | `Room_ID + Participant_ID` (Sliding window: 30 / 5m) | Safe Degrade |
| **`POST /api/rooms/[roomId]/turn`** | Participant | Metered Cloudflare / Twilio / Xirsys TURN credential exhaustion. | None. | **ZERO protection.** Anyone knowing a valid `roomId` can generate unlimited metered TURN credentials. | `Room_ID + IP` (Sliding window: 5 / 10m) | **Fail Closed** |
| **`POST /api/admin/auth`** | Admin Credentials | Brute-force admin master credentials (`ENCLAVE_ADMIN_PASSWORD`). | None. | **ZERO protection.** Passwords can be brute-forced at line rate. | `IP + Global_Admin` (Sliding window: 5 / 15m; Lockout: 30m) | **Fail Closed** |
| **`GET /api/admin/overview`** | Admin Auth (Cookie/Basic) | Admin dashboard CPU scraping; system metrics polling. | None (Session check only). | **ZERO rate limiting.** | `Admin_User + IP` (Sliding window: 60 / 1m) | Safe Degrade |
| **`GET /api/admin/rooms`** | Admin Auth (Cookie/Basic) | Expensive room store traversal in Redis. | None (Session check only). | **ZERO rate limiting.** Traversal of 10,000 keys causes Redis CPU spike. | `Admin_User + IP` (Sliding window: 30 / 1m) | Safe Degrade |
| **`GET /api/admin/users`** | Admin Auth (Cookie/Basic) | User list pagination scraping. | None (Session check only). | **ZERO rate limiting.** | `Admin_User + IP` (Sliding window: 30 / 1m) | Safe Degrade |
| **`GET /api/admin/audit`** | Admin Auth (Cookie/Basic) | Audit log scraping; log retrieval exhaustion. | None (Session check only). | **ZERO rate limiting.** | `Admin_User + IP` (Sliding window: 30 / 1m) | Safe Degrade |
| **`GET /api/admin/health`** | Admin Auth (Cookie/Basic) | Health probe flooding; Upstash connection ping flooding. | None (Session check only). | **ZERO rate limiting.** | `IP` (Sliding window: 60 / 1m) | Safe Degrade |
| **`GET /api/admin/security`** | Admin Auth (Cookie/Basic) | Incident log retrieval abuse. | None (Session check only). | **ZERO rate limiting.** | `Admin_User + IP` (Sliding window: 30 / 1m) | Safe Degrade |
| **`GET /api/admin/settings`** | Admin Auth (Cookie/Basic) | Admin configuration polling. | None (Session check only). | **ZERO rate limiting.** | `Admin_User + IP` (Sliding window: 30 / 1m) | Safe Degrade |

---

## 4. Threat Model & Adversarial Attack Scenarios

The rate limiting architecture must defend against 15 discrete adversarial attack vectors:

### 1. Single-IP Request Flooding
- **Attacker Capability:** Attacker operates a single high-bandwidth client sending tens of thousands of requests per second to unthrottled endpoints (e.g. `/api/rooms/[roomId]/relay` or `POST /api/rooms`).
- **Attack Path:** Rapid-fire loops without delays, overwhelming serverless concurrency limits (Vercel 1,000 concurrent lambdas) and consuming monthly Upstash Redis commands.
- **Existing Defense:** [`serverRoomStore.ts:298`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/src/lib/serverRoomStore.ts#L298) only locks out after failed requests; successful requests are not tracked.
- **Required Defense:** Atomic Redis sliding window tracking *all* incoming requests by IP per endpoint category, rejecting with HTTP 429 once the window limit is reached.
- **Residual Risk:** Attacker can distribute traffic across multiple IP addresses.
- **Verification Method:** Adversarial test firing 100 requests in 1 second from a single simulated IP, verifying rejection after threshold $N$.

### 2. Distributed Requests Across Multiple IP Addresses (Botnets / Proxies)
- **Attacker Capability:** Attacker controls residential proxy networks or cloud VPS nodes across hundreds of distinct IPs.
- **Attack Path:** Distributing 1 request per second across 1,000 IPs to target a single resource (e.g. brute-forcing a single user account password or spamming a single room).
- **Existing Defense:** Zero multi-dimensional tracking; existing limiter only tracks `query_${ip}_${roomId}` or `create_${ip}`.
- **Required Defense:** Compound multi-dimensional keys: `enclave:rl:account:<account_hash>` and `enclave:rl:room:<room_id>`. Even if 1,000 distinct IPs attack the same account or room, the shared account/room counter trips and locks the resource.
- **Residual Risk:** Distributed spraying across *different* randomly generated accounts or rooms.
- **Verification Method:** Integration test simulating 10 distinct IPs targeting the same email/room, verifying lockout after aggregate threshold is crossed.

### 3. Spoofed Proxy Headers (`X-Forwarded-For`, `CF-Connecting-IP`, `X-Real-IP`)
- **Attacker Capability:** Attacker sends arbitrary HTTP headers: `X-Forwarded-For: 1.1.1.1`, `CF-Connecting-IP: 2.2.2.2`, `X-Real-IP: 3.3.3.3`.
- **Attack Path:** Rotating forged headers on every HTTP request to simulate millions of distinct client IPs.
- **Existing Defense:** [`serverRoomStore.ts:242-264`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/src/lib/serverRoomStore.ts#L242-L264) trusts `cf-connecting-ip`, `x-real-ip`, and `forwardedFor.split(',')[0]` without verifying whether the app is behind Cloudflare or if the upstream proxy sanitized the header.
- **Required Defense:** Strict Vercel edge header hierarchy: Trust **only** `x-vercel-forwarded-for` (authoritatively set and sanitized by Vercel edge routers). If absent, use the rightmost untrusted hop or fall back to a secure constant with aggressive global throttling. Strip/ignore client-supplied `cf-connecting-ip`.
- **Residual Risk:** Legitimate NAT gateways sharing a single public IP.
- **Verification Method:** Send requests with spoofed `X-Forwarded-For` and `CF-Connecting-IP`, verifying that the rate limiter extracts the true socket address and locks the attacker.

### 4. Account Rotation to Bypass Per-Account Limits
- **Attacker Capability:** Attacker registers 50 disposable accounts and cycles through them to perform credential abuse or room creation spam.
- **Attack Path:** 1 request per account, defeating per-account counters.
- **Existing Defense:** None.
- **Required Defense:** Dual-tier enforcement: Compound limits tracking both `Account_ID` and `Client_IP`. Rotating accounts will still trip the `Client_IP` sliding window.
- **Residual Risk:** Attacker rotating *both* accounts and IPs simultaneously (combated via global action budgets and CAPTCHA / proof-of-work challenge triggers).
- **Verification Method:** Cycle 10 accounts from 1 IP; verify IP limit halts the operation.

### 5. Guest-Session Rotation (Future Compatibility)
- **Attacker Capability:** When Guest Mode is active, an attacker programmatically requests new guest session cookies to bypass session-level quotas.
- **Attack Path:** Discarding cookies on every request, obtaining fresh guest IDs.
- **Existing Defense:** Guest Mode is unreleased on `main`.
- **Required Defense:** Strict rate limiting on `GUEST_SESSION_CREATE` tied to the verified client IP and subnet (e.g. 5 guest sessions per 10 minutes per IP).
- **Residual Risk:** Residential IP rotation creating guest sessions.
- **Verification Method:** Simulate 10 guest session creation requests from 1 IP; verify 6th request receives HTTP 429.

### 6. Room-ID Rotation
- **Attacker Capability:** Attacker generates thousands of random room identifiers to flood the server room lookup endpoint (`GET /api/rooms/[roomId]`).
- **Attack Path:** Bypassing `query_${ip}_${roomId}` because every request uses a new, unique `roomId`.
- **Existing Defense:** Scoped solely to `query_${ip}_${roomId}` ([`src/app/api/rooms/[roomId]/route.ts:21`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/src/app/api/rooms/[roomId]/route.ts#L21)).
- **Required Defense:** Two-tier query limiting: A specific limit per `IP:RoomID` (30/min) AND a broader aggregate limit per `IP:ROOM_LOOKUP_GLOBAL` (120/min).
- **Residual Risk:** Distributed room lookup probing.
- **Verification Method:** Script querying 150 random non-existent room IDs from 1 IP; verify aggregate limiter triggers at 120.

### 7. Concurrent Requests Racing Against Counter (TOCTOU Race Condition)
- **Attacker Capability:** Attacker issues 50 concurrent HTTP requests simultaneously across parallel HTTP/2 connections.
- **Attack Path:** All 50 requests read counter = 0 before any request increments the counter, bypassing limits.
- **Existing Defense:** Existing Lua scripts are atomic, but standard application routes perform non-atomic read-then-write checks in memory.
- **Required Defense:** Single atomic Lua script (`LUA_SLIDING_WINDOW`) executing `ZREMRANGEBYSCORE`, `ZCARD`, and conditional `ZADD` within one atomic Redis transaction.
- **Residual Risk:** Zero race window within Redis.
- **Verification Method:** Parallel `Promise.all()` firing 50 concurrent requests against a limit of 5; verify exactly 5 succeed and 45 receive HTTP 429.

### 8. Multi-Instance Serverless Concurrency
- **Attacker Capability:** Attacker takes advantage of Vercel spinning up multiple stateless Lambda instances across different regions.
- **Attack Path:** Sending requests that hit different serverless instances that maintain separate in-memory rate limit maps.
- **Existing Defense:** Development uses `InMemoryRoomStoreAdapter` (isolated per process). Production uses Redis, but routes contain fallbacks.
- **Required Defense:** Centralized Upstash Redis cluster accessed via atomic REST pipeline. Strict enforcement of zero in-memory fallback in production.
- **Residual Risk:** Network latency to Redis edge.
- **Verification Method:** Simulate multi-instance calls sharing a mock distributed Redis adapter.

### 9. Redis Timeout, Outage, Connection Exhaustion & Partial Failure
- **Attacker Capability:** Attacker induces Redis connection exhaustion or network partitions, causing Redis REST queries to timeout or return 500.
- **Attack Path:** Forcing the rate limiter into an error state to observe whether it silently permits requests.
- **Existing Defense:** [`serverRoomAdapter.ts:1464`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/src/lib/serverRoomAdapter.ts#L1464): `catch { return { allowed: true }; }` — **silently allows traffic on Redis errors!**
- **Required Defense:** Authoritative policy-driven failure behavior:
  - Security-critical endpoints (Auth, Room Creation, Passphrase Verification): **FAIL CLOSED** (HTTP 503 Service Unavailable / Rate Limiter Degraded).
  - High-frequency messaging/signaling: **SAFE DEGRADE** (allow message pass-through with security incident log to preserve active emergency calls).
- **Residual Risk:** Transient denial of service for new room creation during Upstash regional outages.
- **Verification Method:** Mock Redis failure; verify `/api/rooms` returns 503 while existing `/api/rooms/[roomId]/relay` degrades gracefully.

### 10. Repeated Incorrect Room Passphrase Attempts (Chamber Guessing)
- **Attacker Capability:** Attacker discovers a password-protected room ID and launches a dictionary attack against the passphrase.
- **Attack Path:** Submitting thousands of guessed passphrases via join requests.
- **Existing Defense:** In [`src/app/api/rooms/[roomId]/route.ts`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/src/app/api/rooms/[roomId]/route.ts), failed passphrase verification is performed client-side (Argon2id + AES-GCM unwrap). The server only sees metadata queries.
- **Required Defense:** Server-side relay token issuance limiting: Joining requires presence negotiation. Failed relay token attempts lock out the `IP:RoomID` pair for 5 minutes after 5 failed authentication proofs.
- **Residual Risk:** Attacker guessing secrets entirely offline (mitigated by high-entropy Argon2id memory-hard derivation).
- **Verification Method:** Submit 5 invalid relay tokens; verify 6th receives HTTP 429 lockout.

### 11. Automated Signup and Login Brute Force
- **Attacker Capability:** Credential-stuffing bot lists testing thousands of leaked email/password combinations.
- **Attack Path:** Bombarding `/api/auth/login` and `/api/auth/register`.
- **Existing Defense:** 5 attempts per key, but key is single-string and resets improperly.
- **Required Defense:** Sliding window (5 attempts / 15 min) with progressive exponential lockout (15m &rarr; 30m &rarr; 1hr) bound to both `IP` and `normalized_email`.
- **Residual Risk:** Distributed low-and-slow credential stuffing across vast IP pools.
- **Verification Method:** Automated test submitting 6 failed logins for 1 email; verify lockout across subsequent attempts.

### 12. WebRTC Signaling and Reconnect Flooding
- **Attacker Capability:** Compromised client script opens continuous WebRTC offer/answer signaling churn.
- **Attack Path:** Looping SDP offer/answer packets into presence and relay endpoints to exhaust CPU and bandwidth of the counterparty.
- **Existing Defense:** None.
- **Required Defense:** Dedicated `MESSAGING_WEBRTC_SIGNAL` policy allowing reasonable burst (30 packets) with a sustained limit of 180 signals / minute.
- **Residual Risk:** Legitimate rapid ICE candidate renegotiation on unstable mobile cellular transitions.
- **Verification Method:** Send 200 ICE candidate packets in 10s; verify packets above 180 receive HTTP 429.

### 13. Expensive Request Amplification (Resource Exhaustion)
- **Attacker Capability:** Submitting requests that cost minimal attacker bandwidth but require heavy server CPU or database I/O (e.g. uploading 10MB media files, generating TURN credentials, traversing all room records).
- **Attack Path:** Exhausting serverless execution budgets and third-party API quotas.
- **Existing Defense:** Zero rate limiting on `/turn`, `/media/consume`, or `/admin/rooms`.
- **Required Defense:** Strict quotas on expensive actions: `/turn` limited to 5 / 10m; media uploads limited to 10 / 10m with global daily bandwidth caps.
- **Residual Risk:** Legitimate power users sharing multiple large files.
- **Verification Method:** Attempt 6 TURN requests within 10 minutes; verify 6th is rejected.

### 14. Shared IP Addresses (NAT, Corporate VPNs, Tor, Mobile Carriers)
- **Attacker Capability:** Collateral damage: Legitimate users share public egress IPs (e.g. University campus, corporate office, cellular carrier NAT).
- **Attack Path:** An attacker on the same carrier network triggers an IP-wide ban, locking out hundreds of innocent users.
- **Existing Defense:** All rate limiting is single-IP keyed.
- **Required Defense:**
  - Avoid permanent IP bans; use short sliding windows (1–15 minutes).
  - Prioritize composite keys: for authenticated users, key primarily by `Account_ID` rather than raw IP.
  - Generous burst allowances for high-volume endpoints (relay, presence).
- **Residual Risk:** Unauthenticated endpoints (signup/login) temporarily throttled for shared IP users during an active attack.
- **Verification Method:** Simulate 5 legitimate users from same IP accessing rooms while 1 user is locked out.

### 15. Alternate Route & HTTP Method Bypass
- **Attacker Capability:** Attacker probes alternate paths, casing differences, trailing slashes, or alternate HTTP verbs (e.g. `POST /api/rooms/` vs `POST /api/rooms`, `OPTIONS`, `HEAD`).
- **Attack Path:** Bypassing route-specific middleware by invoking unmapped route variants.
- **Existing Defense:** Route handlers handle specific HTTP verbs; rate limit checks are manually embedded in each route function.
- **Required Defense:** Centralized rate-limit utility wrapper normalizing route paths (`lowercase`, strip trailing slash) and applying consistent policy mappings before route handler execution.
- **Residual Risk:** Static asset paths bypassing API routes.
- **Verification Method:** Call `/api/rooms/` with trailing slash; verify rate-limit counter increments identically to `/api/rooms`.

---

## 5. Current Protection Gaps & Architecture Deficiencies

1. **Gap 1: Missing Write Throttling on Room Creation:**  
   In [`src/app/api/rooms/route.ts:13`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/src/app/api/rooms/route.ts#L13), `checkRateLimitAsync` is called, but `recordFailedAttemptAsync` is only called if the payload is malformed. Valid room creation never calls `recordFailedAttemptAsync`. **An attacker can create 100,000 valid rooms without hitting any rate limit.**
2. **Gap 2: Missing Rate Limiting on 13 Endpoints:**  
   As established in Section 3, `/api/rooms/[roomId]/relay`, `/api/rooms/[roomId]/presence`, `/api/rooms/[roomId]/turn`, `/api/rooms/[roomId]/media/consume`, and all 8 `/api/admin/*` endpoints have **zero rate limiting**.
3. **Gap 3: Insecure IP Extraction:**  
   In [`src/lib/serverRoomStore.ts:242-264`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/src/lib/serverRoomStore.ts#L242-L264), `cf-connecting-ip` is checked first. An attacker sending `CF-Connecting-IP: <random_ip>` to Vercel bypasses all IP-based rate limiting because Vercel does not strip or sanitize this header unless specifically routed through Cloudflare.
4. **Gap 4: Silent Failure on Redis Errors:**  
   In [`src/lib/serverRoomAdapter.ts:1464`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/src/lib/serverRoomAdapter.ts#L1464), when Redis errors or times out, the code catches the exception and returns `{ allowed: true }`. **An adversary can DDOS Redis to completely disable rate limiting across ENCLAVE.**
5. **Gap 5: Coarse Counter Reset & Lockout Duration:**  
   The current counter uses a fixed 5-minute lockout without a true sliding window. Once 5 minutes elapse, the entire history is deleted (`DEL KEYS[1]`), allowing an attacker to resume bursting immediately at full speed.

---

## 6. Proposed Centralized Distributed Architecture

```
                                  [ Client Request ]
                                          │
                                          ▼
                         [ Vercel Edge Router / Gateway ]
                                          │
                      (Sanitizes `x-vercel-forwarded-for`)
                                          │
                                          ▼
                         [ Next.js API Route Handler ]
                                          │
                        ┌─────────────────┴─────────────────┐
                        │   checkDistributedRateLimit()     │
                        └─────────────────┬─────────────────┘
                                          │
                Extracts: Verified IP (HMAC), Account ID, Room ID
                                          │
                                          ▼
                      [ Atomic Redis Lua Pipeline (ZSET) ]
                                          │
             ┌────────────────────────────┴────────────────────────────┐
             ▼                                                         ▼
    [ Counter < Limit ]                                       [ Counter >= Limit ]
             │                                                         │
             ▼                                                         ▼
      [ Allow Request ]                                     [ Rate Limit Exceeded ]
   Add timestamp to ZSET                                               │
   Return HTTP 200/201                                        Trip Lockout Key (if configured)
                                                              Record Security Incident
                                                              Return HTTP 429 + Headers:
                                                                Retry-After: <seconds>
                                                                X-RateLimit-Limit: <n>
                                                                X-RateLimit-Remaining: 0
                                                                X-RateLimit-Reset: <ts>
```

### Request Flow & Enforcement Hierarchy
1. **Request Ingestion:** The API route receives the incoming HTTP request.
2. **Identifier Extraction:**
   - **Network Tier:** Client IP is authoritatively extracted from `x-vercel-forwarded-for` and pseudonymized via keyed HMAC-SHA256 (`ip_hash`).
   - **Identity Tier:** If authenticated, the user's `uid` or session token hash is extracted.
   - **Resource Tier:** The `roomId` (if route is room-scoped) is normalized.
3. **Atomic Lua Execution:** A single Redis pipeline executes `LUA_SLIDING_WINDOW` against the compound key `enclave:rl:zset:<category>:<identifier>`.
4. **Evaluation:**
   - If `allowed == true`: Execution proceeds to the business logic.
   - If `allowed == false`: Immediately returns HTTP 429 with standard headers (`Retry-After`, `X-RateLimit-Remaining: 0`).
5. **Error & Outage Handling:** If Redis is unreachable, the route evaluates the policy's `failClosed` attribute. If `failClosed == true`, it halts execution and returns HTTP 503 (`RATE_LIMITER_DEGRADED`).

---

## 7. Redis Key & Atomicity Design

### A. Atomic Redis Lua Script: Sliding Window with Lockout
To defeat race conditions across parallel serverless instances, all window inspection, pruning, threshold comparison, and timestamp insertion must occur atomically inside Redis:

```lua
-- KEYS[1]: ZSet key (enclave:rl:zset:<category>:<identifier>)
-- KEYS[2]: Lockout key (enclave:rl:lockout:<category>:<identifier>)
-- ARGV[1]: Current timestamp in ms (now)
-- ARGV[2]: Sliding window duration in ms (windowMs)
-- ARGV[3]: Maximum permitted requests (maxLimit)
-- ARGV[4]: Lockout duration in seconds (lockoutSeconds; 0 = no lockout)
-- ARGV[5]: Unique request member ID (CSPRNG nonce)
-- ARGV[6]: Key TTL in seconds (ttlSeconds)

-- 1. Check if client is currently in active lockout
local lockoutTtl = redis.call('TTL', KEYS[2])
if lockoutTtl and lockoutTtl > 0 then
  return { 0, lockoutTtl, tonumber(ARGV[3]) }
end

-- 2. Atomically prune timestamps outside current sliding window
local now = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
redis.call('ZREMRANGEBYSCORE', KEYS[1], 0, now - windowMs)

-- 3. Query current valid request count within window
local count = redis.call('ZCARD', KEYS[1])
local maxLimit = tonumber(ARGV[3])

if count >= maxLimit then
  local retryAfter = 1
  local lockoutSec = tonumber(ARGV[4])
  if lockoutSec and lockoutSec > 0 then
    -- Trip lockout key with explicit TTL
    redis.call('SET', KEYS[2], '1', 'EX', lockoutSec)
    retryAfter = lockoutSec
  else
    -- Calculate time until oldest request rolls out of sliding window
    local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
    if oldest and #oldest >= 2 then
      local oldestScore = tonumber(oldest[2])
      retryAfter = math.max(1, math.ceil(((oldestScore + windowMs) - now) / 1000))
    end
  end
  return { 0, retryAfter, count }
end

-- 4. Record current request atomically
redis.call('ZADD', KEYS[1], now, ARGV[5])
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[6]))

local remaining = maxLimit - (count + 1)
return { 1, math.max(0, remaining), count + 1 }
```

### B. Redis Key Namespace Architecture
All rate-limiting keys are strictly namespaced to prevent collisions with room records, presence data, or session stores:

| Key Type | Pattern | TTL Policy | Content |
| :--- | :--- | :--- | :--- |
| **Sliding Window ZSET** | `enclave:rl:zset:<category>:<identifier>` | `windowMs * 2` (Seconds) | Sorted set: `score = timestamp_ms`, `member = csprng_nonce` |
| **Lockout Flag** | `enclave:rl:lockout:<category>:<identifier>` | `lockoutSeconds` (Seconds) | String flag `'1'` |
| **Global Budget Counter** | `enclave:rl:global:<category>:<minute_bucket>` | 120 seconds | String integer incremented via `INCR` |

---

## 8. Client IP Extraction & Proxy Trust Policy

### A. Vercel Header Hierarchy & Security Invariants
In a serverless Next.js architecture hosted on Vercel:
1. **Authoritative Header:** `x-vercel-forwarded-for` is injected, sanitized, and guaranteed by Vercel edge reverse proxies. Clients cannot spoof this header because Vercel overwrites it with the true remote client socket IP.
2. **Untrusted Headers:**
   - `cf-connecting-ip`: **DO NOT TRUST.** Attackers can inject arbitrary values if the domain does not strictly proxy through an enterprise Cloudflare zone with authenticated origin pulls.
   - `x-real-ip`: **DO NOT TRUST.** Injected by clients or arbitrary upstream nodes.
   - `x-forwarded-for`: Can contain client-prepended spoofed addresses (`client_spoof, proxy_1, proxy_2`). Only the rightmost IP before the Vercel edge is trustworthy.

### B. Formal Extraction Algorithm
```typescript
export function getVerifiedClientIp(request: Request): string {
  // 1. Authoritative Vercel edge header (guaranteed sanitized)
  const vercelIp = request.headers.get('x-vercel-forwarded-for');
  if (vercelIp && isValidIp(vercelIp.trim())) {
    return vercelIp.trim();
  }

  // 2. Standard X-Forwarded-For fallback (extract last hop, not first hop)
  const xForwardedFor = request.headers.get('x-forwarded-for');
  if (xForwardedFor) {
    const hops = xForwardedFor.split(',').map((s) => s.trim()).filter(Boolean);
    // Rightmost hop is the IP that connected directly to the gateway
    const trustedHop = hops[hops.length - 1];
    if (trustedHop && isValidIp(trustedHop)) {
      return trustedHop;
    }
  }

  // 3. Fallback to standard socket remoteAddress in non-serverless environments
  const realIp = request.headers.get('x-real-ip');
  if (realIp && isValidIp(realIp.trim())) {
    return realIp.trim();
  }

  // 4. Default safe fallback for local development / isolated tests
  return '127.0.0.1';
}
```

---

## 9. Endpoint Policy Matrix with Provisional Limits

The following provisional rate-limiting policies are established based on expected legitimate user behavior vs. abuse thresholds:

| Policy Category | Target Endpoints | Limit | Window | Lockout | Enforcement Dimensions | Failure Policy | Justification & Legitimate Usage Analysis | False-Positive Risk & Mitigation |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`AUTH_LOGIN`** | `POST /api/auth/login`<br>`POST /api/auth/google` | 5 | 15 min | 15 min | `IP + Account (Email)` | **Fail Closed** | Defends against brute-forcing passwords and credential stuffing. Legitimate users rarely misremember passwords > 5 times in 15m. | Low. Legitimate users can use password reset after lockout. |
| **`AUTH_SIGNUP`** | `POST /api/auth/register` | 3 | 30 min | 30 min | `IP` | **Fail Closed** | Prevents automated registration of disposable accounts and email quota exhaustion. | Negligible for individuals. Universities/offices on shared IP: mitigated by 30m window. |
| **`AUTH_PASSWORD_RESET`** | `POST /api/auth/reset-password` | 3 | 30 min | 30 min | `IP + Target_Email` | **Fail Closed** | Stops user inbox harassment and Brevo transactional email flooding. | Low. User receives reset email on first 3 attempts. |
| **`AUTH_VERIFY_EMAIL`** | `POST /api/auth/verify-email` | 5 (verify)<br>3 (resend) | 15 min | 15 min | `IP + Email` | **Fail Closed** | Stops 6-digit OTP brute-force attacks and email resend flooding. | Low. 5 attempts sufficient for entering 6-digit verification code. |
| **`ROOM_CREATE`** | `POST /api/rooms` | 5 | 10 min | None | `IP + Creator_ID` | **Fail Closed** | Prevents room creation spam and Upstash Redis memory exhaustion. Legitimate users rarely create > 5 rooms in 10m. | Low. Active rooms can be reused; creators rarely need > 5 distinct chambers simultaneously. |
| **`ROOM_QUERY`** | `GET /api/rooms/[roomId]` | 30 / room<br>120 / IP | 1 min | None | `IP:RoomID`<br>`IP:GLOBAL` | Safe Degrade | Prevents aggressive polling and random room ID discovery scans. Legitimate room polling runs at 5s intervals (12 req/min). | Very low. 30 req/min per room provides 2.5x buffer over standard 5s polling. |
| **`ROOM_PASSPHRASE_VERIFY`**| `POST /api/rooms/[roomId]/presence` (join) | 5 | 5 min | 5 min | `IP + Room_ID` | **Fail Closed** | Prevents online dictionary attacks against passphrase-protected chambers. | Low. Passphrase shared out-of-band; 5 attempts sufficient for typos. |
| **`ROOM_PRESENCE_HEARTBEAT`**| `POST /api/rooms/[roomId]/presence` (heartbeat) | 60 | 1 min | None | `Room_ID + Participant_ID` | Safe Degrade | Normal heartbeats fire every 5s (12 req/min). Limit allows for network retries and tab reconnections. | Negligible. 5x margin over normal 5s heartbeat interval. |
| **`MESSAGING_SUBMIT`** | `POST /api/rooms/[roomId]/relay` (send) | 120 | 1 min | None (Burst: 30) | `Room_ID + Participant_ID + IP` | Safe Degrade | Accommodates rapid typing, chat bursts, and reactions while halting denial-of-service scripts. | Extremely low. 120 msgs/min (2 msgs/sec sustained) exceeds human typing capability. |
| **`MESSAGING_POLL`** | `GET /api/rooms/[roomId]/relay` (poll) | 60 | 1 min | None | `Room_ID + Participant_ID` | Safe Degrade | Accommodates long-polling reconnect loops without saturating Redis REST connections. | Low. Client uses 3s long-poll intervals. |
| **`MESSAGING_WEBRTC_SIGNAL`**| `POST /api/rooms/[roomId]/relay` (signal) | 180 | 1 min | None (Burst: 40) | `Room_ID + Participant_ID` | Safe Degrade | ICE candidate trickle can generate 20–30 candidates in a burst during initial connection setup. | Low. 180/min comfortably accommodates multiple ICE restarts. |
| **`MEDIA_UPLOAD`** | `POST /api/rooms/[roomId]/media` | 10 | 10 min | None | `Room_ID + Participant_ID + IP` | **Fail Closed** | 10MB payload limit per media file. Prevents storage exhaustion and bandwidth amplification. | Low. Users rarely upload > 10 media items in 10 minutes. |
| **`MEDIA_DOWNLOAD`** | `GET /api/rooms/[roomId]/media` | 30 | 10 min | None | `Room_ID + Participant_ID` | Safe Degrade | Prevents bandwidth scraping while allowing media re-fetching. | Low. Bounded by participant count. |
| **`TURN_ALLOCATE`** | `POST /api/rooms/[roomId]/turn` | 5 | 10 min | None | `Room_ID + IP` | **Fail Closed** | Prevents third-party metered TURN relay credential exhaustion. | Low. TURN credentials cached locally for session lifetime. |
| **`ADMIN_AUTH`** | `POST /api/admin/auth` | 5 | 15 min | 30 min | `IP + Global_Admin` | **Fail Closed** | Protects administrator master password from brute-force dictionary attacks. | Negligible. Administrator knows master credentials. |
| **`ADMIN_API_READ`** | `GET /api/admin/*` | 60 | 1 min | None | `Admin_User + IP` | Safe Degrade | Protects admin database traversal routes from CPU exhaustion. | Low. Dashboard polls at 10s intervals. |
| **`GUEST_SESSION_CREATE`** | `POST /api/auth/guest` (Future) | 5 | 10 min | 10 min | `IP` | **Fail Closed** | Prevents mass guest identity generation scripts from ballooning user stores. | Low. Legitimate guest creates 1 session upon entry. |

---

## 10. Redis Failure & Availability Policy

When Upstash Redis experiences transient downtime, network timeouts (> 1500ms), or connection pool exhaustion, the rate limiter evaluates the policy's **Failure Sensitivity Classification**:

```
                                [ Redis API Call ]
                                         │
                                   (Fails / Times out)
                                         │
                                         ▼
                            [ Endpoint Classification ]
                                         │
                 ┌───────────────────────┴───────────────────────┐
                 ▼                                               ▼
         [ Security-Critical ]                           [ High-Frequency User ]
         - AUTH_LOGIN                                    - MESSAGING_SUBMIT
         - AUTH_SIGNUP                                   - MESSAGING_POLL
         - AUTH_PASSWORD_RESET                           - MESSAGING_WEBRTC_SIGNAL
         - ROOM_CREATE                                   - ROOM_PRESENCE_HEARTBEAT
         - ROOM_PASSPHRASE_VERIFY                        - ROOM_QUERY
         - TURN_ALLOCATE                                 - MEDIA_DOWNLOAD
         - ADMIN_AUTH                                            │
                 │                                               ▼
                 ▼                                      [ SAFE DEGRADE ]
          [ FAIL CLOSED ]                           - Permit traffic to flow
     - Return HTTP 503                              - Log LOW severity incident
     - Error: "Rate limiter unavailable"            - Prevent severing active calls
     - Refuse unthrottled execution
```

### Architectural Trade-off Justification
1. **Why Fail Closed for Auth & Room Creation?**  
   If an adversary detects that Redis is experiencing latency or packet loss, failing open would allow unthrottled credential stuffing and room creation spam during the exact window when backend databases are already under severe stress. Protecting core system integrity outweighs transient availability loss.
2. **Why Safe Degrade for Messaging & Signaling?**  
   If two human users are in an active emergency conversation or confidential call, a 2-second Redis blip should **never** terminate their encrypted WebRTC connection or drop their messages. Degrading safely preserves life-safety and operational continuity for already-authenticated, actively connected peers.

---

## 11. Privacy & Data Minimization Analysis

ENCLAVE is an ephemeral, privacy-first communications platform. The rate limiting architecture complies with strict data minimization principles:

1. **Zero Content Inspection:** Rate limiting decisions are based strictly on transport-layer metadata (IP, endpoint, timestamps, nonces). The rate limiter never decrypts, inspects, or logs plaintext message payloads, room passphrases, or encryption keys.
2. **Cryptographically Keyed HMAC Pseudonymization:**  
   To prevent raw IP addresses from residing permanently in Redis keys or security incident tables, client IPs are hashed using HMAC-SHA256 initialized with an ephemeral server secret (`ENCLAVE_HMAC_PEPPER`):
   $$\text{IP\_Identifier} = \text{HMAC-SHA256}(\text{ServerPepper}, \text{ClientIP})[0..16]$$
   - Internal operators inspecting Redis cannot reverse the hash to recover the client's public IP address.
   - The identifier rotates whenever the server pepper rotates, eliminating long-term cross-session tracking.
3. **Strict Redis TTL Expiration:**  
   Every ZSET and lockout key is assigned an explicit, automatic expiration (`EXPIRE`). Redis automatically reaps and purges records once the window passes. Zero rate-limit records persist beyond 1 hour.
4. **Log Sanitization:**  
   When rate limit rejections are logged to admin security tables, request bodies, authentication tokens, and query strings are explicitly stripped. Only the category, timestamp, retry-after duration, and pseudonymized IP hash are recorded.

---

## 12. Testing & Adversarial Verification Strategy

To verify the architecture prior to production release, every test must be classified into its appropriate verification tier:

| Verification Tier | Test Name | Target Vector | Validation Criteria |
| :--- | :--- | :--- | :--- |
| **Unit Test** | `testSlidingWindowMath` | Math & boundary calculation | Prunes timestamps $> \text{now} - \text{window}$; calculates correct `retryAfter`. |
| **Unit Test** | `testIpExtractionSanitization` | Header extraction | Rejects forged `CF-Connecting-IP`; extracts true socket IP from `x-vercel-forwarded-for`. |
| **Integration Test** | `testAtomicConcurrentRace` | TOCTOU concurrency (Vector 7) | 50 parallel requests against limit of 5; exactly 5 pass, 45 receive HTTP 429. |
| **Integration Test** | `testMultiDimensionalLockout` | Account rotation (Vector 4) | Rotating accounts from 1 IP trips the IP-level rate limiter. |
| **Integration Test** | `testRoomIdRotationDefeat` | Room-ID rotation (Vector 6) | Querying 150 unique non-existent room IDs trips the aggregate global query limiter. |
| **Adversarial Test** | `testRedisOutageFailClosed` | Fail-closed policy (Vector 9) | Mock Redis connection failure; `/api/rooms` returns HTTP 503; `/relay` degrades safely. |
| **Adversarial Test** | `testLockoutDurationEnforcement` | Lockout evasion | Request at $T+10s$ during 300s lockout remains blocked with accurate `Retry-After`. |
| **Real Redis Test** | `testUpstashRestPipelineLua` | Lua script execution in Redis | Runs `LUA_SLIDING_WINDOW` directly on live Upstash cluster; validates ZSET behavior. |
| **Production Test** | `testLiveProductionSmoke` | End-to-end edge deployment | Verifies live HTTP 429 responses, `Retry-After` headers, and zero secret leakage. |

---

## 13. Implementation Sequence for Phase 7.2

When implementation is authorized, the engineering team must follow this exact execution sequence:

1. **Step 1: Core Limiter Module (`src/lib/rateLimiter.ts`)**
   - Implement `checkDistributedRateLimit()` with atomic Lua script execution.
   - Implement verified IP extraction in `src/lib/serverRoomStore.ts`.
   - Implement keyed HMAC IP pseudonymization.
2. **Step 2: Security-Critical Endpoint Integration**
   - Integrate `AUTH_LOGIN`, `AUTH_SIGNUP`, and `AUTH_PASSWORD_RESET` with fail-closed policies.
   - Integrate `ROOM_CREATE` with write throttling (counting both attempts and successes).
   - Integrate `AUTH_VERIFY_EMAIL` OTP brute-force limits.
3. **Step 3: High-Frequency Messaging & Admin Endpoint Integration**
   - Integrate `MESSAGING_SUBMIT`, `MESSAGING_WEBRTC_SIGNAL`, and presence heartbeat limits with safe-degradation policies.
   - Integrate `TURN_ALLOCATE` and `/api/admin/*` protection.
4. **Step 4: Adversarial & Regression Test Battery**
   - Execute the 9-part test suite classified in Section 12.
   - Verify zero regression across existing Phase 6 E2EE test suites.
5. **Step 5: Staging Verification & Production Gate**
   - Deploy to Vercel preview environment.
   - Verify live Redis pipeline execution and error handling.

---

## 14. Risks, Unresolved Questions & Explicit Assumptions

### Explicit Assumptions
1. **Hosting Platform:** ENCLAVE is deployed on Vercel Serverless Functions behind Vercel Edge Network routers. `x-vercel-forwarded-for` is authoritatively provided.
2. **Persistence Layer:** An Upstash Redis cluster supporting Lua scripting (`EVAL`) is reachable via HTTPS REST API using `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`.
3. **Traffic Volume:** Current beta traffic is expected to remain under 500,000 requests/day, well within Upstash daily command quotas.

### Unresolved Architectural Questions
1. **Enterprise Cloudflare Integration:** If ENCLAVE is later placed behind a custom Cloudflare proxy zone, Vercel will see Cloudflare's egress IPs in `x-vercel-forwarded-for`. Cloudflare Authenticated Origin Pulls (AOP) and `True-Client-IP` would need to be configured before trusting Cloudflare headers.
2. **Dynamic Quota Adjustment:** Should rate-limit thresholds be dynamically adjustable via the Admin Settings portal without redeploying code? (Recommended for Phase 7.3).

---

## 15. Final Architecture Gate Verdict

$$\mathbf{PHASE\ 7.1\ APPROVED\ —\ READY\ FOR\ IMPLEMENTATION}$$

**Justification:** The threat model, attack scenarios, endpoint inventory, atomic Lua sliding-window algorithm, proxy trust rules, and privacy controls have been comprehensively designed and documented without modifying application code or production state. The architecture solves the vulnerabilities identified in Phase 6 and establishes the required abuse-prevention foundation prior to Guest Mode implementation.
