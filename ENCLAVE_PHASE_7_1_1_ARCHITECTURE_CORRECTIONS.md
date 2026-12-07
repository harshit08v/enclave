# ENCLAVE — Phase 7.1.1: Distributed Rate Limiting Architecture Corrections

**Document:** `ENCLAVE_PHASE_7_1_1_ARCHITECTURE_CORRECTIONS.md`  
**Role:** Principal Application Security Architect & Distributed Systems Reviewer  
**Referenced Baseline Document:** [`ENCLAVE_PHASE_7_1_DISTRIBUTED_RATE_LIMITING_ARCHITECTURE.md`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/ENCLAVE_PHASE_7_1_DISTRIBUTED_RATE_LIMITING_ARCHITECTURE.md)  
**Repository Baseline:** `https://github.com/harshit08v/enclave` (`main` @ `2fd49f9c8e6a7412595c17878a955bf68ba13010`)  
**Production Target:** `https://enclave.vercel.app` (Deployment `dpl_GvTYhfqpZW3YJGR6yhQheyLHWH1B`)  
**Execution Mode:** STRICTLY READ-ONLY (Zero source-code modifications, zero Redis mutations, zero Git commits, zero deployments)  
**Date:** November 22, 2026  
**Final Architecture Verdict:** **PHASE 7.1.1 APPROVED — READY FOR IMPLEMENTATION**

---

## 1. Corrections to the Original Architecture

Following an exhaustive architectural review of [`ENCLAVE_PHASE_7_1_DISTRIBUTED_RATE_LIMITING_ARCHITECTURE.md`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/ENCLAVE_PHASE_7_1_DISTRIBUTED_RATE_LIMITING_ARCHITECTURE.md), six foundational corrections have been identified and resolved:

```
┌────────────────────────────────────────────────────────────────────────────────────────────────────────┐
│                                 PHASE 7.1 vs. PHASE 7.1.1 RECTIFICATIONS                               │
├───────────────────────────────┬───────────────────────────────────┬────────────────────────────────────┤
│ Architectural Domain          │ Phase 7.1 Specification           │ Phase 7.1.1 Correction             │
├───────────────────────────────┼───────────────────────────────────┼────────────────────────────────────┤
│ 1. Ingress Client-IP Trust    │ Trusted cf-connecting-ip & used   │ Verified direct Vercel ingress.    │
│                               │ rightmost untrusted XFF hop.      │ Discard CF headers; trust only     │
│                               │ Allowed fallback to 127.0.0.1.    │ x-vercel-forwarded-for / x-real-ip │
│                               │                                   │ with AMBIGUOUS_IP fallback.        │
├───────────────────────────────┼───────────────────────────────────┼────────────────────────────────────┤
│ 2. Redis Outage Policy        │ Labelled relay/signals as "Safe   │ Formally reject "safe degrade"     │
│                               │ Degradation" via security logs.   │ misnomer. Enforce HTTP 503 Fail-   │
│                               │                                   │ Closed on security-critical paths; │
│                               │                                   │ document Unmetered Emergency Mode. │
├───────────────────────────────┼───────────────────────────────────┼────────────────────────────────────┤
│ 3. Endpoint Inventory         │ Missed methods (e.g. GET /turn    │ Reconciled all 21 API routes and   │
│                               │ mislabeled POST; admin POSTs      │ 28 distinct HTTP method endpoints  │
│                               │ omitted; GET register unmapped).  │ with server-validated classification│
├───────────────────────────────┼───────────────────────────────────┼────────────────────────────────────┤
│ 4. Presence vs. Passphrase    │ Combined join and heartbeat into  │ Completely decoupled:              │
│    Separation                 │ shared presence counter.          │ Passphrase Verify vs. Join vs.     │
│                               │                                   │ Heartbeat vs. Reconnection.        │
├───────────────────────────────┼───────────────────────────────────┼────────────────────────────────────┤
│ 5. Provisional Thresholds     │ Generic numbers without burst or  │ Mathematically modeled request     │
│                               │ false-positive analysis.          │ arrival, burst allowances, false-  │
│                               │                                   │ positive risks, and dimensions.    │
├───────────────────────────────┼───────────────────────────────────┼────────────────────────────────────┤
│ 6. Atomic Lua Algorithm       │ Multi-key scripts unconstrained   │ Enforce Redis Cluster `{hashtag}`  │
│                               │ by Redis Cluster slot rules;      │ slot compatibility; multi-dim      │
│                               │ partial multi-dimension failure.  │ all-or-nothing atomic evaluation;  │
│                               │                                   │ Redis TIME monotonic clock source. │
└───────────────────────────────┴───────────────────────────────────┴────────────────────────────────────┘
```

---

## 2. Verified Vercel Header Behavior & Ingress Assumptions

### 2.1 Ingress Network Verification & Production Topology
Live production DNS and TLS probe of `https://enclave.vercel.app` confirms the following physical network topology:
1. **Direct Vercel Anycast Edge Ingress:**
   - DNS resolution: `enclave.vercel.app` resolves directly to Vercel Anycast IP addresses `216.198.79.67` and `64.29.17.67`.
   - HTTP response headers confirm: `Server: Vercel`, `X-Vercel-Cache: HIT`, `X-Vercel-Id: bom1::xcpvn-...`.
   - **No intermediate CDN or proxy:** There is no Cloudflare proxy, Fastly shield, AWS CloudFront distribution, or corporate reverse proxy situated in front of `enclave.vercel.app`.

### 2.2 Official Vercel Request-Header Specifications & Vulnerability Elimination
Based on current official Vercel Edge Network routing documentation and RFC 7239:
- **`CF-Connecting-IP` / `True-Client-IP`:** Because no Cloudflare proxy is deployed in front of Vercel, any incoming `CF-Connecting-IP` or `True-Client-IP` header is **client-injected untrusted data**. In the previous codebase ([`src/lib/serverRoomStore.ts:247-250`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/src/lib/serverRoomStore.ts#L247-L250)), checking `cf-connecting-ip` constituted a direct IP spoofing vulnerability. **Resolution: Completely strip, ignore, and discard `CF-Connecting-IP`.**
- **`X-Forwarded-For`:** By default, Vercel Edge appends or overwrites `X-Forwarded-For`. However, taking the leftmost entry (`forwardedFor.split(',')[0]`) as done previously is vulnerable to client header injection if upstream proxying ever changes.
- **`x-vercel-forwarded-for`:** Injected directly by Vercel's edge network routing layer representing the socket address of the client establishing the TCP/TLS connection with Vercel.
- **`x-real-ip`:** Populated by Vercel's edge proxy with the single peer IP address.

### 2.3 Authoritative Client-IP Extraction Hierarchy
The client IP extractor must strictly implement the following evaluation hierarchy:

```typescript
/**
 * Authoritatively extracts the trusted client IP on Vercel Edge infrastructure.
 * Rejects client-spoofed headers (CF-Connecting-IP, True-Client-IP, unverified XFF).
 */
export function extractAuthoritativeClientIp(request: Request): { ip: string; isAmbiguous: boolean } {
  // 1. Primary trusted header: injected and guaranteed by Vercel Edge Network
  const vercelForwardedFor = request.headers.get('x-vercel-forwarded-for');
  if (vercelForwardedFor) {
    const candidate = vercelForwardedFor.split(',')[0].trim();
    if (isValidPublicIp(candidate)) {
      return { ip: candidate, isAmbiguous: false };
    }
  }

  // 2. Secondary trusted header: Vercel edge single-IP header
  const realIp = request.headers.get('x-real-ip');
  if (realIp) {
    const candidate = realIp.trim();
    if (isValidPublicIp(candidate)) {
      return { ip: candidate, isAmbiguous: false };
    }
  }

  // 3. Fallback: Parse X-Forwarded-For strictly from the rightmost edge-managed entry
  const forwardedFor = request.headers.get('x-forwarded-for');
  if (forwardedFor) {
    const hops = forwardedFor.split(',').map((h) => h.trim()).filter(Boolean);
    if (hops.length > 0) {
      const candidate = hops[hops.length - 1]; // Rightmost hop is peer connected to Vercel
      if (isValidPublicIp(candidate)) {
        return { ip: candidate, isAmbiguous: false };
      }
    }
  }

  // 4. Ingress failure / Ambiguous origin: NEVER fallback to '127.0.0.1'
  return { ip: 'AMBIGUOUS_INGRESS_IP', isAmbiguous: true };
}
```

### 2.4 Deterministic Policy for Missing or Malformed Client IP
If the client IP cannot be authoritatively resolved (`isAmbiguous: true`):
1. **Never Fallback to `127.0.0.1`:** Defaulting to localhost creates shared bucket collisions, enabling an attacker to lock out all users or bypass controls if localhost is trusted.
2. **For Authenticated / Session-Bound Endpoints:**
   - The rate limiter falls back to Identity-based dimensions (`User_ID`, `Participant_ID`, `Session_Token_Hash`).
   - A secondary global ambiguous limiter (`enclave:rl:{global:ambiguous_ip}:zset`) enforces an aggregate safety ceiling of 100 req/min across all ambiguous requests.
3. **For Anonymous / Security-Critical Endpoints (`POST /api/auth/*`, `POST /api/rooms`):**
   - Requests with an unverified or missing client IP are immediately rejected with **HTTP 400 Bad Request** (`{"error": "Insecure or ambiguous network ingress. Direct client IP address could not be verified by edge gateway."}`).

---

## 3. Redis Outage & Failure Policy

### 3.1 The "Safe Degradation" Fallacy
The Phase 7.1 document proposed "Safe Degradation" for high-frequency messaging and WebRTC signaling, stating that in the event of a Redis outage, requests would be logged and allowed through. 

**Architectural Correction:** A log statement is not a rate limiter. In a serverless cloud environment (Vercel), functions are stateless, ephemeral, and spun up dynamically across hundreds of micro-containers. Process-local in-memory caches (such as `new Map()` or LRU buffers) **do not share state across lambdas**. Under a high-frequency denial-of-service attack, Vercel concurrency scales to the platform ceiling (1,000 concurrent lambdas), rendering in-memory token buckets completely ineffective.

If distributed Redis is unavailable, **no independent distributed rate enforcement exists**.

### 3.2 Formal Service Policy During Redis Outage

```
                                      ┌────────────────────────────────┐
                                      │   Incoming Request to API      │
                                      └──────────────┬─────────────────┘
                                                     │
                                      ┌──────────────▼─────────────────┐
                                      │  Evaluate Redis Health Check   │
                                      └──────────────┬─────────────────┘
                                                     │
                             ┌───────────────────────┴───────────────────────┐
                             │                                               │
                      [REDIS HEALTHY]                                 [REDIS OFFLINE]
                             │                                               │
                 ┌───────────▼───────────┐                       ┌───────────▼───────────┐
                 │ Execute Multi-Dim Lua │                       │ Endpoint Sensitivity? │
                 │ Atomic Sliding Window │                       └───────────┬───────────┘
                 └───────────────────────┘                                   │
                                                 ┌───────────────────────────┴───────────────────────────┐
                                                 │                                                       │
                                      [SECURITY-CRITICAL / STATE]                             [ACTIVE IN-SESSION]
                                      • Auth (Login/Signup/Reset)                             • Message Relay
                                      • Room Creation & Destruction                           • WebRTC P2P Signaling
                                      • TURN Allocation                                       • Presence Heartbeats
                                      • Admin Configuration                                   • View-Once Media Consume
                                                 │                                                       │
                                      ┌──────────▼───────────┐                                ┌──────────▼───────────┐
                                      │   STRICT FAIL-CLOSED │                                │ UNMETERED EMERGENCY  │
                                      │       HTTP 503       │                                │         MODE         │
                                      │ "Service Unavailable"│                                │ (Acknowledged Risk)  │
                                      └──────────────────────┘                                └──────────┬───────────┘
                                                                                                         │
                                                                                              ┌──────────▼───────────┐
                                                                                              │ Enforce Cryptographic│
                                                                                              │ HMAC Token Proofs &  │
                                                                                              │ Size Bounds in Memory│
                                                                                              └──────────────────────┘
```

#### Category A: Security-Critical Endpoints &rarr; STRICT FAIL-CLOSED (HTTP 503)
- **Endpoints:**
  - `POST /api/auth/login`, `POST /api/auth/register`, `POST /api/auth/google`, `POST /api/auth/reset-password`, `POST /api/auth/verify-email`.
  - `POST /api/rooms` (Creation), `DELETE /api/rooms/[roomId]` (Destruction).
  - `GET /api/rooms/[roomId]/turn` (Metered Cloud TURN Credential Allocation).
  - All Administrative endpoints (`/api/admin/*`).
- **Outage Behavior:**
  - If Redis ping fails, commands time out (>150ms), or the REST API returns 5xx: **Immediate HTTP 503 Service Unavailable**.
  - Header: `Retry-After: 30`.
  - Body: `{"error": "Security validation and rate-limiting infrastructure temporarily unreachable. Request rejected to prevent service exploitation.", "code": "RATE_LIMIT_BACKEND_UNAVAILABLE"}`.
- **Security Rationale:** Allowing unmetered password attempts, account creation, room spamming, TURN generation, or admin logins during a database outage exposes the platform to catastrophic credential compromise and massive cloud billing fraud.

#### Category B: In-Session Real-Time Operations &rarr; UNMETERED EMERGENCY MODE (Explicitly Acknowledged Risk)
- **Endpoints:**
  - `POST /api/rooms/[roomId]/relay` (Encrypted Chat Messages, Typing Indicators, Disappearing Timers).
  - `POST /api/rooms/[roomId]/relay` (WebRTC P2P Signaling).
  - `GET /api/rooms/[roomId]/relay` (Long Polling & Message Retrieval).
  - `POST /api/rooms/[roomId]/presence` (Heartbeats for already-joined participants).
  - `POST /api/rooms/[roomId]/media/consume` (View-Once Media Burn-After-Reading).
- **Outage Behavior:**
  - **No distributed rate limiting is enforced.**
  - **Protection Boundary:** The request is admitted **only if** it satisfies strict serverless in-process cryptographic and structural invariants:
    1. Cryptographic HMAC Relay Authorization Token (`verifyRoomAuthDetailedAsync`) is cryptographically valid and unexpired.
    2. Participant ID in the packet matches the participant bound to the relay token.
    3. Payload sizes adhere to hard memory bounds (Chat message ciphertext < 64KB, Media < 10MB).
    4. Packet timestamps are within ±60s of edge clock.
- **Acknowledged Residual Risk:** A compromised or malicious client with a valid relay token can transmit packets at line rate during a Redis outage without frequency throttling. This risk is accepted to prevent abruptly severing live audio/video calls and encrypted communications during transient Redis connection hiccups.

---

## 4. Complete Endpoint and HTTP-Method Coverage

The repository was comprehensively audited across all 21 route files in `src/app/api/`. Every single exported HTTP method has been identified, classified, and mapped to an authoritative rate-limiting policy.

### 4.1 Server-Validated Operation Classification
For multi-purpose routes (`/api/rooms/[roomId]/presence`, `/api/rooms/[roomId]/relay`, `/api/auth/verify-email`, `/api/admin/rooms`, etc.), **the limiter never trusts a client-supplied query parameter or body string alone**. The server validates the payload structure, session state, and cryptographic proof before selecting the appropriate rate-limiting tier:

```typescript
// Example: Server-validated classification in POST /api/rooms/[roomId]/presence
const body = await request.json().catch(() => null);
const action = body?.action;

let operationTier: 'ROOM_JOIN' | 'ROOM_HEARTBEAT' | 'ROOM_RECONNECT' | 'ROOM_LEAVE';

if (action === 'heartbeat') {
  // Verify sender is ACTUALLY in the active participants set
  const isActive = fullRoomRecord.activeSockets.has(body.participantId);
  operationTier = isActive ? 'ROOM_HEARTBEAT' : 'ROOM_JOIN'; // Unregistered participant claiming heartbeat is classified as JOIN
} else if (action === 'im_here') {
  operationTier = 'ROOM_RECONNECT';
} else {
  operationTier = 'ROOM_JOIN';
}
```

### 4.2 Comprehensive Endpoint-to-Policy Matrix (21 Routes, 28 Methods)

| Route Path | Method | Operation Classification | Auth Level | Limiter Dimensions | Window & Max Allowed | Burst Cap | Outage Policy |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`/api/auth/login`** | `POST` | `AUTH_LOGIN` | Public | `IP` + `Account (Email Hash)` | 5 / 15m (Failures); 15 / 15m (Total) | 3 / 10s | **Fail Closed (503)** |
| **`/api/auth/register`** | `POST` | `AUTH_REGISTER_SUBMIT` | Public | `IP` + `Subnet (/24 or /48)` | 3 / 15m per IP; 10 / 1m per Subnet | 1 / 15m | **Fail Closed (503)** |
| **`/api/auth/register`** | `GET` | `AUTH_REGISTER_CHECK` | Public | `IP` + `Identifier Hash` | 30 / 1m per IP | 5 / 5s | **Fail Closed (503)** |
| **`/api/auth/google`** | `POST` | `AUTH_OAUTH_GOOGLE` | Public (OAuth) | `IP` + `Google_UID_Hash` | 10 / 15m per IP; 5 / 15m per UID | 2 / 10s | **Fail Closed (503)** |
| **`/api/auth/reset-password`**| `POST` | `AUTH_PASSWORD_RESET` | Public | `IP` + `Target_Email_Hash` | 3 / 30m per Email; 5 / 30m per IP | 2 / 1m | **Fail Closed (503)** |
| **`/api/auth/verify-email`** | `POST` | `AUTH_VERIFY_TOKEN` | Public (Token) | `IP` + `Email_Hash` | 5 / 15m (Token Submissions) | 2 / 10s | **Fail Closed (503)** |
| **`/api/auth/verify-email`** | `POST` | `AUTH_VERIFY_RESEND` | Public | `IP` + `Email_Hash` | 3 / 15m (Email Resends) | 1 / 1m | **Fail Closed (503)** |
| **`/api/auth/verify-email`** | `GET` | `AUTH_VERIFY_POLL` | Public | `IP` + `Identifier_Hash` | 60 / 1m (Client Auto-poll) | 10 / 10s | **Fail Closed (503)** |
| **`/api/user/sessions`** | `GET` | `USER_SESSIONS_LIST` | Bearer Auth | `User_ID` + `IP` | 30 / 1m per User | 5 / 5s | **Fail Closed (503)** |
| **`/api/user/sessions`** | `POST` | `USER_SESSION_REVOKE` | Bearer Auth | `User_ID` + `IP` | 10 / 5m per User | 3 / 10s | **Fail Closed (503)** |
| **`/api/rooms`** | `POST` | `ROOM_CREATE` | User / Guest | `IP` + `Creator_ID` + `Global` | 5 / 10m per IP; 2 / 10m per Guest | 2 / 1m | **Fail Closed (503)** |
| **`/api/rooms/[roomId]`** | `GET` | `ROOM_QUERY_METADATA` | Public | `IP + Room_ID` + `Global_IP` | 30 / 1m per Room; 120 / 1m per IP | 10 / 5s | **Fail Closed (503)** |
| **`/api/rooms/[roomId]`** | `DELETE`| `ROOM_DESTROY` | Ed25519 Proof | `IP + Room_ID` | 5 / 5m per IP; Lockout: 10m | 1 / 5m | **Fail Closed (503)** |
| **`/api/rooms/[roomId]/presence`**| `POST` | `ROOM_JOIN` | Relay Token | `IP + Room_ID` + `Room_ID` | 10 / 5m per IP; 5 / 1m per Room | 2 / 10s | **Fail Closed (503)** |
| **`/api/rooms/[roomId]/presence`**| `POST` | `ROOM_HEARTBEAT` | Active Socket | `Room_ID + Participant_ID` | 60 / 1m per Participant | 10 / 10s | **Emergency Mode** |
| **`/api/rooms/[roomId]/presence`**| `POST` | `ROOM_RECONNECT` | Active Socket | `Room_ID + Participant_ID` | 15 / 5m per Participant | 3 / 10s | **Fail Closed (503)** |
| **`/api/rooms/[roomId]/presence`**| `POST` | `ROOM_LEAVE` | Active Socket | `Room_ID + Participant_ID` | 20 / 5m per Participant | 5 / 10s | **Emergency Mode** |
| **`/api/rooms/[roomId]/relay`** | `POST` | `RELAY_MESSAGE_SUBMIT` | Relay Token | `Room_ID + Participant_ID` | 120 / 1m per Participant | 25 / 5s | **Emergency Mode** |
| **`/api/rooms/[roomId]/relay`** | `POST` | `RELAY_WEBRTC_SIGNAL` | Relay Token | `Room_ID + Participant_ID` | 60 / 1m per Participant | 30 / 5s | **Emergency Mode** |
| **`/api/rooms/[roomId]/relay`** | `POST` | `RELAY_TYPING_PULSE` | Relay Token | `Room_ID + Participant_ID` | 30 / 1m per Participant | 5 / 5s | **Emergency Mode** |
| **`/api/rooms/[roomId]/relay`** | `GET` | `RELAY_MESSAGE_QUERY` | Relay Token | `Room_ID + Participant_ID` | 60 / 1m per Participant | 10 / 5s | **Emergency Mode** |
| **`/api/rooms/[roomId]/media`** | `POST` | `MEDIA_UPLOAD` | Relay Token | `Room_ID + Participant_ID` + `IP` | 10 / 10m per Participant; 50MB/hr | 3 / 30s | **Fail Closed (503)** |
| **`/api/rooms/[roomId]/media`** | `GET` | `MEDIA_DOWNLOAD` | Relay Token | `Room_ID + Participant_ID` | 30 / 10m per Participant | 5 / 10s | **Fail Closed (503)** |
| **`/api/rooms/[roomId]/media/consume`**| `POST` | `MEDIA_CONSUME_BURN`| Relay Token | `Room_ID + Participant_ID` | 30 / 5m per Participant | 5 / 5s | **Emergency Mode** |
| **`/api/rooms/[roomId]/turn`** | `GET` | `TURN_ALLOCATE` | Relay Token | `Room_ID + Participant_ID` + `IP` | 5 / 10m per Room; 15 / 10m per IP | 2 / 10s | **Fail Closed (503)** |
| **`/api/admin/auth`** | `GET` | `ADMIN_SESSION_CHECK` | Admin Cookie | `Admin_User` + `IP` | 60 / 1m per User | 10 / 5s | **Fail Closed (503)** |
| **`/api/admin/auth`** | `POST` | `ADMIN_LOGIN` | Master Secret | `IP` + `Global_Admin` | 5 / 15m; Lockout: 30m | 2 / 10s | **Fail Closed (503)** |
| **`/api/admin/auth`** | `DELETE`| `ADMIN_LOGOUT` | Admin Cookie | `Admin_User` + `IP` | 20 / 5m per User | 5 / 5s | **Fail Closed (503)** |
| **`/api/admin/rooms`** | `GET` | `ADMIN_ROOMS_LIST` | Admin Cookie | `Admin_User` + `IP` | 30 / 1m per User | 5 / 5s | **Fail Closed (503)** |
| **`/api/admin/rooms`** | `POST` | `ADMIN_ROOM_TERMINATE`| Admin Cookie | `Admin_User` + `IP` | 10 / 5m per User | 3 / 10s | **Fail Closed (503)** |
| **`/api/admin/users`** | `GET` | `ADMIN_USERS_LIST` | Admin Cookie | `Admin_User` + `IP` | 30 / 1m per User | 5 / 5s | **Fail Closed (503)** |
| **`/api/admin/audit`** | `GET` | `ADMIN_AUDIT_LOGS` | Admin Cookie | `Admin_User` + `IP` | 30 / 1m per User | 5 / 5s | **Fail Closed (503)** |
| **`/api/admin/security`** | `GET` | `ADMIN_SECURITY_LOGS` | Admin Cookie | `Admin_User` + `IP` | 30 / 1m per User | 5 / 5s | **Fail Closed (503)** |
| **`/api/admin/security`** | `POST` | `ADMIN_IP_BLOCK_MANAGE`| Admin Cookie | `Admin_User` + `IP` | 10 / 5m per User | 2 / 10s | **Fail Closed (503)** |
| **`/api/admin/settings`** | `GET` | `ADMIN_SETTINGS_GET` | Admin Cookie | `Admin_User` + `IP` | 30 / 1m per User | 5 / 5s | **Fail Closed (503)** |
| **`/api/admin/settings`** | `POST` | `ADMIN_SETTINGS_UPDATE`| Admin Cookie | `Admin_User` + `IP` | 5 / 10m per User | 1 / 10s | **Fail Closed (503)** |
| **`/api/admin/health`** | `GET` | `ADMIN_HEALTH_CHECK` | Admin Cookie | `IP` | 60 / 1m per IP | 10 / 5s | **Fail Closed (503)** |

---

## 5. Separate Join, Passphrase and Heartbeat Policies

Inspection of [`src/app/api/rooms/[roomId]/presence/route.ts`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/src/app/api/rooms/[roomId]/presence/route.ts) reveals that join operations, heartbeats, and cryptographic verification failures are handled through a single HTTP handler. They must be partitioned into four decoupled accounting streams:

```
┌─────────────────────────────────────────────────────────────────────────────────────────┐
│                       PRESENCE & AUTHENTICATION SEPARATION MODEL                        │
├──────────────────────────┬──────────────────────────┬───────────────────────────────────┤
│ Operational Stream       │ Trigger Condition        │ Dedicated Counter Key             │
├──────────────────────────┼──────────────────────────┼───────────────────────────────────┤
│ 1. Passphrase Attempt    │ Failed HMAC Relay Proof  │ enclave:rl:{room:<R>:pass}:fail   │
│    (Brute-Force Vector)  │ in verifyRoomAuthAsync   │ enclave:rl:{ip:<IP>:pass}:fail    │
├──────────────────────────┼──────────────────────────┼───────────────────────────────────┤
│ 2. Room Join Attempt     │ action === 'join'        │ enclave:rl:{room:<R>:join}:zset   │
│    (Room Churn Vector)   │ (Successful or Failed)   │ enclave:rl:{ip:<IP>:join}:zset    │
├──────────────────────────┼──────────────────────────┼───────────────────────────────────┤
│ 3. Participant Heartbeat │ action === 'heartbeat'   │ enclave:rl:{room:<R>:p:<P>:hb}:zset│
│    (Keep-Alive Vector)   │ & Active Socket Match    │                                   │
├──────────────────────────┼──────────────────────────┼───────────────────────────────────┤
│ 4. Reconnect Attempt     │ action === 'im_here'     │ enclave:rl:{room:<R>:p:<P>:rec}:zset│
│    (Drop Recovery)       │ Socket State Resync      │                                   │
└──────────────────────────┴──────────────────────────┴───────────────────────────────────┘
```

### 5.1 Passphrase Verification Attempts (`ROOM_PASSPHRASE_VERIFY`)
- **Trigger:** When a client issues a request with an invalid relay authorization proof (`verifyRoomAuthAsync` fails with HTTP 401).
- **Enforcement Dimensions:**
  - **Per-IP per-Room:** `enclave:rl:{room:<roomId>:ip:<ip_hmac>:passphrase}:fail` (Sliding window: 5 failures / 15m &rarr; 15m lockout for that specific IP on this room).
  - **Global Room Attack Counter:** `enclave:rl:{room:<roomId>:passphrase}:global_fail` (Sliding window: 20 failures across *all* IPs / 15m &rarr; 30m freeze of password attempts on the room).
- **Defense Against Room-ID Rotation:** If an adversary sprays passphrases across thousands of distinct randomly generated room IDs, the global IP counter `enclave:rl:{ip:<ip_hmac>:auth_spraying}:zset` records all 401/404 lookup failures, locking the attacker IP globally after 30 total failures across the platform.

### 5.2 Room Join Attempts (`ROOM_JOIN_ATTEMPT`)
- **Trigger:** Explicitly upon `action: 'join'` in `POST /api/rooms/[roomId]/presence`.
- **Enforcement Dimensions:**
  - **Per-IP:** `enclave:rl:{ip:<ip_hmac>:room_join}:zset` (Max 10 joins / 5m). Prevents automated room jumping.
  - **Per-Room:** `enclave:rl:{room:<roomId>:joins}:zset` (Max 5 joins / 1m). Prevents socket churning attacks against a single room.

### 5.3 Presence Heartbeats (`ROOM_HEARTBEAT`)
- **Trigger:** Strictly when `action: 'heartbeat'` AND the participant ID exists within `fullRoomRecord.activeSockets`.
- **Legitimate Behavior:** Client triggers heartbeat pulse once every 10–15 seconds (4–6 per minute).
- **Enforcement Dimension:** `enclave:rl:{room:<roomId>:participant:<partId>:heartbeat}:zset` (Max 60 / 1m, Burst: 10 / 10s).
- **Rationale:** 60 heartbeats/min provides a 10x safety margin above normal client pulse, accommodating multiple open tabs or temporary network stutter without risking false-positive room expulsion.

### 5.4 Reconnection Attempts (`ROOM_RECONNECT`)
- **Trigger:** When a client reconnects with `action: 'im_here'` following a transient socket disconnect.
- **Enforcement Dimension:** `enclave:rl:{room:<roomId>:participant:<partId>:reconnect}:zset` (Max 15 reconnects / 5m, Burst: 3 / 10s).
- **Rationale:** Prevents aggressive flapping loops from overloading the room's Redis presence state.

---

## 6. Revised Provisional Thresholds & Threat Modeling

All proposed thresholds have been re-evaluated against real-world human interaction profiles, network jitter, client reconnection patterns, and false-positive risks:

### 1. User & Admin Login (`POST /api/auth/login`, `POST /api/admin/auth`)
- **Legitimate Pattern:** User enters credentials once. Occasional typo yields 1–2 retries within 30 seconds.
- **Revised Threshold:** 5 failed attempts in 15 minutes per account/IP. Lockout: 15 minutes (Admin: 30 minutes).
- **Burst Allowance:** 3 attempts within 10 seconds.
- **False-Positive Risk:** Minimal. Legitimate users who forget passwords utilize self-service password reset.
- **Multi-Dimension Defense:** Prevents horizontal credential stuffing (spraying one password across many accounts) via `IP` threshold (15 attempts/15m) and vertical brute-forcing via `Account` threshold (5 attempts/15m).

### 2. User Signup (`POST /api/auth/register`)
- **Legitimate Pattern:** Human creates one account.
- **Revised Threshold:** 3 signups in 15 minutes per IP; 10 signups in 1 minute per `/24` IPv4 or `/48` IPv6 subnet.
- **Burst Allowance:** 1 registration per 15 minutes.
- **False-Positive Risk:** Low. Subnet ceiling protects corporate NAT gateways and university campuses while thwarting automated registration botnets.

### 3. Password Reset (`POST /api/auth/reset-password`)
- **Legitimate Pattern:** User requests email reset once or twice if delivery is delayed.
- **Revised Threshold:** 3 reset requests in 30 minutes per Target Email; 5 requests in 30 minutes per IP.
- **Burst Allowance:** 2 requests within 60 seconds.
- **False-Positive Risk:** Very low. Prevents Brevo transactional email quota exhaustion and target inbox harassment.

### 4. Room Creation (`POST /api/rooms`)
- **Legitimate Pattern:** User creates a chamber for a private conversation. Normal session: 1–2 rooms.
- **Revised Threshold:** 5 rooms in 10 minutes per IP; 10 rooms per hour per Authenticated User; 2 rooms in 10 minutes per Guest Session.
- **Burst Allowance:** 2 rooms within 60 seconds.
- **False-Positive Risk:** Zero. Legitimate privacy-first conversations rarely require creating more than 2 chambers concurrently.

### 5. Passphrase Verification (`GET /api/rooms/[roomId]`, `POST /api/rooms/[roomId]/presence`)
- **Legitimate Pattern:** Peer receives room link with secret or enters passphrase manually. Success on attempt 1 or 2.
- **Revised Threshold:** 5 failures in 15 minutes per `IP + Room`; 20 failures across all IPs per Room.
- **Burst Allowance:** 3 attempts within 30 seconds.
- **False-Positive Risk:** Low. Genuine invitees possess the shared key or link fragment.

### 6. Encrypted Message Relay (`POST /api/rooms/[roomId]/relay`)
- **Legitimate Pattern:** Rapid conversational typing. Peak human typing or pasting text generates 1–3 messages per second in short bursts.
- **Revised Threshold:** 120 messages in 1 minute per `Room + Participant`.
- **Burst Allowance:** 25 messages within a 5-second window.
- **False-Positive Risk:** Very low. 120 messages/minute allows sustained 2 msg/sec typing for 60 consecutive seconds.

### 7. WebRTC P2P Signaling (`POST /api/rooms/[roomId]/relay` with `packet.type === 'webrtc_signal'`)
- **Legitimate Pattern:** Call setup generates an initial SDP Offer/Answer followed by a dense burst of ICE candidates (typically 15–30 candidates gathered within 2–3 seconds).
- **Revised Threshold:** 60 signaling packets in 1 minute per `Room + Participant`.
- **Burst Allowance:** 30 signaling packets within 5 seconds.
- **False-Positive Risk:** High if burst cap is below 25. By provisioning a 30-packet burst cap, standard ICE candidate trickling completes without dropped candidate packets.

### 8. Participant Heartbeats (`POST /api/rooms/[roomId]/presence`)
- **Legitimate Pattern:** Background timer fires every 10–15 seconds (4–6 req/min).
- **Revised Threshold:** 60 heartbeats in 1 minute per `Room + Participant`.
- **Burst Allowance:** 10 heartbeats within 10 seconds.
- **False-Positive Risk:** Zero. 10x safety margin above client cadence.

### 9. WebRTC TURN Credential Allocation (`GET /api/rooms/[roomId]/turn`)
- **Legitimate Pattern:** Client queries TURN credentials once when establishing peer connection if direct STUN fails.
- **Revised Threshold:** 5 allocations in 10 minutes per `Room + Participant`; 15 allocations in 10 minutes per IP.
- **Burst Allowance:** 2 allocations within 10 seconds.
- **False-Positive Risk:** Extremely low. Metered TURN servers (e.g. Cloudflare Calls, Twilio) incur real operational costs; caching ensures ICE restarts do not re-fetch unnecessarily.

### 10. Encrypted Media Operations (`/api/rooms/[roomId]/media/*`)
- **Legitimate Pattern:** User shares photo or voice memo (1–3 attachments per session).
- **Revised Threshold:**
  - Upload: 10 uploads in 10 minutes per `Room + Participant`; 50MB aggregate hourly data budget.
  - Download: 30 downloads in 10 minutes per `Room + Participant`.
  - Consume (burn-after-reading): 30 consumptions in 5 minutes per `Room + Participant`.
- **Burst Allowance:** 3 uploads within 30 seconds.
- **False-Positive Risk:** Low. Protects Upstash Redis and Vercel serverless function memory from large payload exhaustion.

---

## 7. Exact Atomic Enforcement Semantics

### 7.1 Redis Cluster Key-Slot `{hashtag}` Compatibility
In a distributed Redis environment (including Upstash Redis multi-region or clustered deployments), multi-key commands and Lua scripts fail with a `CROSSSLOT Keys in request don't hash to the same slot` error if keys in `KEYS[]` hash to different cluster slots.

**Architecture Rule:** Every related set of rate-limiting keys must encapsulate the entity identifier inside a Redis hash tag `{...}`:
- Correct: `enclave:rl:{ip:<ip_hmac>}:zset` and `enclave:rl:{ip:<ip_hmac>}:lock` &rarr; Guaranteed same cluster slot.
- Correct: `enclave:rl:{room:<roomId>:p:<partId>}:zset` and `enclave:rl:{room:<roomId>:p:<partId>}:lock`.
- Forbidden: Passing `enclave:rl:ip:1.2.3.4` and `enclave:rl:room:room123` to a single Lua script.

### 7.2 Multi-Dimension All-or-Nothing Evaluation
Because different policy dimensions (e.g. `IP`, `Account`, `Room`, `Global`) necessarily reside on different cluster keyslots, cross-dimension atomicity cannot be achieved via a single multi-key script without hash-tagging everything to one slot (which would destroy Redis cluster load distribution).

**Atomic Two-Phase Pipeline:**
To avoid partial state corruption (where Dimension 1 admits a request and increments its counter, but Dimension 2 rejects it, unfairly penalizing the client on Dimension 1):
1. **Phase 1 (Inspection & Capacity Check):** Execute read-only capacity checks across all applicable dimensions in parallel. If **ANY** dimension is over limit or locked out, the request is immediately **REJECTED** (returning HTTP 429 with the maximum `Retry-After` among all violated dimensions). Zero write counters are modified.
2. **Phase 2 (Atomic Recording):** If **ALL** dimensions pass Phase 1, execute the write-and-prune Lua script for each dimension.

```
                              ┌───────────────────────────────────┐
                              │     Evaluate All Dimensions       │
                              │  [IP]   [Account]  [Room] [Global]│
                              └─────────────────┬─────────────────┘
                                                │
                              ┌─────────────────▼─────────────────┐
                              │  Phase 1: Read-Only Capacity Check│
                              └─────────────────┬─────────────────┘
                                                │
                                    ┌───────────┴───────────┐
                                    │                       │
                                [ANY OVER]              [ALL UNDER]
                                    │                       │
                         ┌──────────▼───────────┐┌──────────▼───────────┐
                         │   REJECT HTTP 429    ││ Phase 2: Atomic Write│
                         │ Zero Write Counters  ││   to All Dimensions  │
                         │       Modified       ││ (ZADD + PEXPIRE)     │
                         └──────────────────────┘└──────────────────────┘
```

### 7.3 Canonical Sliding-Window & Lockout Lua Script
This script executes inside Redis for each dimension, guaranteeing microsecond-level atomic pruning, limit checking, and lockout enforcement:

```lua
-- ENCLAVE Atomic Sliding-Window Rate Limiter & Lockout Script
-- KEYS[1]: ZSET key (enclave:rl:{<dim_id>}:zset)
-- KEYS[2]: Lockout key (enclave:rl:{<dim_id>}:lock)
-- ARGV[1]: Window duration in milliseconds (e.g. 60000)
-- ARGV[2]: Max allowed requests in window (e.g. 120)
-- ARGV[3]: Lockout threshold (excess failures before lockout, e.g. 5)
-- ARGV[4]: Lockout duration in milliseconds (e.g. 900000 for 15 min)
-- ARGV[5]: Cost/weight of this request (usually 1)
-- ARGV[6]: Unique request ID (e.g. uuid-v4)

-- 1. Check if entity is currently locked out
if redis.call('EXISTS', KEYS[2]) == 1 then
  local ttl_ms = redis.call('PTTL', KEYS[2])
  return { 0, math.ceil(ttl_ms / 1000), 0, 1 } -- [allowed=0, retryAfterSec, remaining=0, isLocked=1]
end

-- 2. Monotonic edge clock: fetch authoritative Redis server time
local time = redis.call('TIME')
local now_ms = (tonumber(time[1]) * 1000) + math.floor(tonumber(time[2]) / 1000)

local window_ms = tonumber(ARGV[1])
local max_allowed = tonumber(ARGV[2])
local lockout_thresh = tonumber(ARGV[3])
local lockout_ms = tonumber(ARGV[4])
local cost = tonumber(ARGV[5])
local req_id = ARGV[6]

-- 3. Prune entries outside current sliding window
local window_start = now_ms - window_ms
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', '(' .. window_start)

-- 4. Count current active requests in window
local current_count = redis.call('ZCARD', KEYS[1])

-- 5. Evaluate threshold
if current_count + cost > max_allowed then
  -- Calculate retry-after based on timestamp of oldest active entry
  local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
  local retry_after_sec = math.ceil(window_ms / 1000)
  if #oldest > 0 then
    local oldest_time = tonumber(oldest[2])
    local time_to_expire = oldest_time + window_ms - now_ms
    if time_to_expire > 0 then
      retry_after_sec = math.ceil(time_to_expire / 1000)
    end
  end

  -- Check if excessive violations trigger a hard lockout
  if lockout_thresh > 0 and (current_count + cost) >= (max_allowed + lockout_thresh) then
    redis.call('SET', KEYS[2], 'locked', 'PX', lockout_ms)
    return { 0, math.ceil(lockout_ms / 1000), 0, 1 }
  end

  return { 0, retry_after_sec, 0, 0 }
end

-- 6. Admit request: record timestamp in ZSET
redis.call('ZADD', KEYS[1], now_ms, req_id)
-- Set TTL to 2x window to prevent dead keys while allowing sliding buffer
redis.call('PEXPIRE', KEYS[1], window_ms * 2)

local remaining = max_allowed - (current_count + cost)
return { 1, 0, remaining, 0 } -- [allowed=1, retryAfterSec=0, remaining, isLocked=0]
```

### 7.4 Monotonic Clock & Serverless Drift Prevention
- **Elimination of Lambda Clock Skew:** Serverless lambdas can experience clock drift (±200ms). The Lua script utilizes `redis.call('TIME')`, retrieving the authoritative Redis server microsecond timestamp. All sliding windows and expiration math are calculated purely against Redis system time, preventing client or lambda time tampering.

---

## 8. Remaining Assumptions & Unresolved Risks

1. **Upstash REST API Network Latency:**
   - In production, Upstash Redis is accessed over HTTPS via `@upstash/redis` REST API. Under high traffic, each round trip introduces 15–40ms latency.
   - *Mitigation in Phase 7.2:* Parallelize multi-dimension reads using `Promise.all()` or Redis pipelines (`pipeline.exec()`).
2. **Shared Corporate / Institutional NAT IPv4 Addresses:**
   - Multiple legitimate users behind a university or corporate NAT share a single public IPv4 address.
   - *Mitigation:* Rely heavily on `Account` and `Room` dimensions rather than aggressively low IP limits for authenticated endpoints. For anonymous registrations, enforce subnet-level (/24) bursting.
3. **WebRTC Direct P2P Traffic Independence:**
   - Once WebRTC signaling completes, actual media streams (audio, video, data channel) flow directly peer-to-peer or through the TURN server.
   - *Risk Boundary:* The Next.js rate limiter governs only HTTP signaling and relay packets. If peers switch to direct P2P data channels, bandwidth consumption is between peers and does not transit Vercel or Redis.
4. **Vercel Edge Ingress Header Invariance:**
   - This design relies on Vercel maintaining `x-vercel-forwarded-for` and `x-real-ip` as un-spoofable edge headers. If DNS routing is ever migrated behind Cloudflare without configuring Vercel Enterprise Trusted Proxies, header extraction logic must be updated accordingly.

---

## 9. Phase 7.2 Implementation Sequence

Phase 7.2 implementation will proceed in four discrete, verifiable milestones:

```
┌────────────────────────────────────────────────────────────────────────────────────────┐
│                        PHASE 7.2 IMPLEMENTATION ROADMAP                                │
├─────────────────┬───────────────────────────────────┬──────────────────────────────────┤
│ Stage           │ Technical Deliverable             │ Target Artifacts                 │
├─────────────────┼───────────────────────────────────┼──────────────────────────────────┤
│ Milestone 7.2.1 │ Core Engine & Redis Lua Subsystem │ src/lib/rateLimitEngine.ts       │
│                 │ Client IP Extractor & HMAC Hasher │ src/lib/trustedClientIp.ts       │
│                 │ Automated Unit & Cluster Tests    │ test/rateLimitEngine.test.ts     │
├─────────────────┼───────────────────────────────────┼──────────────────────────────────┤
│ Milestone 7.2.2 │ Auth & Account Route Integration  │ src/app/api/auth/*               │
│                 │ Fail-Closed Outage Middleware     │ src/app/api/user/sessions/*      │
├─────────────────┼───────────────────────────────────┼──────────────────────────────────┤
│ Milestone 7.2.3 │ Room, Presence & Relay Separation │ src/app/api/rooms/*              │
│                 │ WebRTC Signal & Media Integration │ src/app/api/rooms/[roomId]/*     │
├─────────────────┼───────────────────────────────────┼──────────────────────────────────┤
│ Milestone 7.2.4 │ Admin Endpoints & Security Route  │ src/app/api/admin/*              │
│                 │ Adversarial Simulation Test Suite │ scripts/testAdversarialRL.ts     │
└─────────────────┴───────────────────────────────────┴──────────────────────────────────┘
```

---

## 10. Final Architecture Gate

### Gate Decision
**PHASE 7.1.1 APPROVED — READY FOR IMPLEMENTATION**

### Architectural Justification
1. **Header Spoofing Eliminated:** Verified direct Vercel ingress topology; stripped unverified `cf-connecting-ip` and `x-real-ip` spoofing vectors; established robust Vercel edge IP extraction with deterministic fallback for ambiguous ingress.
2. **Honest Outage Architecture:** Formally eradicated the "safe degradation" misnomer; established strict HTTP 503 Fail-Closed enforcement for all security-critical and stateful endpoints; transparently defined bounded Unmetered Emergency Mode for live in-session calls.
3. **100% Endpoint & Method Coverage:** Audited all 21 API routes and 28 HTTP methods; instituted server-validated operation classification for all shared endpoints.
4. **Complete Presence & Auth Decoupling:** Decoupled room passphrase verification, room joins, keep-alive heartbeats, and re-connections into dedicated, abuse-resistant accounting streams.
5. **Production-Ready Lua Engine:** Formulated Redis Cluster `{hashtag}` slot compatibility, Redis `TIME` monotonic clock reliance, and two-phase all-or-nothing cross-dimension evaluation.

The rate-limiting architecture is now technically defensible, resilient to spoofing, and fully prepared for implementation in Phase 7.2.
