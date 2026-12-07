# ENCLAVE — Phase 7.2.1: Distributed Rate Limit Core Engine Implementation Report

**Document:** `ENCLAVE_PHASE_7_2_1_CORE_ENGINE_IMPLEMENTATION_REPORT.md`  
**Role:** Principal Redis Engineer, Application Security Architect & Senior TypeScript Backend Engineer  
**Reference Architecture:**
- [`ENCLAVE_PHASE_7_1_DISTRIBUTED_RATE_LIMITING_ARCHITECTURE.md`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/ENCLAVE_PHASE_7_1_DISTRIBUTED_RATE_LIMITING_ARCHITECTURE.md)
- [`ENCLAVE_PHASE_7_1_1_ARCHITECTURE_CORRECTIONS.md`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/ENCLAVE_PHASE_7_1_1_ARCHITECTURE_CORRECTIONS.md)
- [`ENCLAVE_PHASE_7_1_2_FINAL_ARCHITECTURE_GATE.md`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/ENCLAVE_PHASE_7_1_2_FINAL_ARCHITECTURE_GATE.md)  
**Repository Baseline:** `https://github.com/harshit08v/enclave` (`main` @ `2fd49f9c8e6a7412595c17878a955bf68ba13010`)  
**Target Environment:** Local Workspace & Live Upstash Redis REST Cluster  
**Execution Scope:** Core Engine, Trusted IP Extraction, HMAC Pseudonymization & Automated Tests  
**Date:** November 22, 2026  
**Final Milestone Verdict:** **PHASE 7.2.1 COMPLETE — CORE ENGINE VERIFIED**

---

## 1. Executive Summary & Authorization Compliance

In strict compliance with the **Limited Implementation Authorization** for Phase 7.2.1:
1. **Implemented Centralized Distributed Rate Limit Engine:** Created [`src/lib/rateLimitEngine.ts`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/src/lib/rateLimitEngine.ts) providing atomic sliding-window limiting, Redis Cluster hash-tag slot grouping, wall-clock watermark clamping, hard lockout tracking, and typed fail-closed error classification.
2. **Implemented Trusted Client IP Extractor & HMAC Pseudonymization:** Created [`src/lib/trustedClientIp.ts`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/src/lib/trustedClientIp.ts) strictly enforcing Vercel edge ingress headers (`x-vercel-forwarded-for` > `x-real-ip` > rightmost `x-forwarded-for`), rejecting spoofed `CF-Connecting-IP`, eliminating `127.0.0.1` fallbacks in favor of explicit `AMBIGUOUS_INGRESS_IP`, and providing keyed HMAC-SHA256 pseudonymization.
3. **Comprehensive Verification Battery (100% Pass Rate):**
   - Created [`tests/trustedClientIp.test.ts`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/tests/trustedClientIp.test.ts) covering 9 discrete IP validation, octal rejection, IPv6 format, spoof defense, and pseudonymization test categories.
   - Created [`tests/rateLimitEngine.test.ts`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/tests/rateLimitEngine.test.ts) covering 8 comprehensive test parts, including exact boundaries, one-request-beyond, sliding-window roll-off, hard lockouts, clock rollbacks, timeout/500 error classification, sequential multi-dimensional overcount tracking, and **live Upstash Redis cluster concurrency bursts (`Promise.all`)**.
   - Integrated into [`tests/runAllTests.ts`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/tests/runAllTests.ts), expanding the master test suite from 22 to **24 test suites with a 100% pass rate**.
4. **Scope Boundaries Strictly Preserved:**
   - **Zero API route integrations:** None of the 21 API routes under `src/app/api/` were modified.
   - **Zero relay / signaling / presence / guest mode modifications.**
   - **Zero Git commits, zero Git pushes, and zero production deployments.**

---

## 2. Exact Modified and Added Files

```
┌──────────────────────────────────────┬──────────┬──────────────────────────────────────────────────────────────┐
│ File Path                            │ Status   │ Architectural Purpose                                        │
├──────────────────────────────────────┼──────────┼──────────────────────────────────────────────────────────────┤
│ src/lib/trustedClientIp.ts           │ Added    │ Trusted Vercel Edge IP extraction, spoof rejection & HMAC    │
│ src/lib/rateLimitEngine.ts           │ Added    │ Centralized Redis Lua atomic sliding-window engine           │
│ tests/trustedClientIp.test.ts        │ Added    │ Unit test battery for IP validation and pseudonymization    │
│ tests/rateLimitEngine.test.ts        │ Added    │ Concurrency, boundary, lockout, clock & live Redis tests     │
│ tests/runAllTests.ts                 │ Modified │ Integrated new test suites (24 suites total, 100% pass)     │
│ scripts/testProductionSmoke.ts       │ Modified │ Fixed TypeScript typing on NODE_ENV process.env assignment   │
└──────────────────────────────────────┴──────────┴──────────────────────────────────────────────────────────────┘
```

---

## 3. Rate Limit Engine Architecture

### 3.1 Redis Cluster Key-Slot Design
To prevent Redis Cluster `CROSSSLOT Keys in request don't hash to the same slot` errors without triggering the **hashtag scalability collapse** anti-pattern, [`src/lib/rateLimitEngine.ts`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/src/lib/rateLimitEngine.ts) computes dimension-specific hash tags:

$$\text{hashtag} = \{\text{cleanName}:\text{cleanIdentifier}\}$$

For any dimension (e.g. `dim.name = 'ip'`, `dim.identifier = 'e3b0c44...'`), the following keys are generated:
- **ZSET Key:** `enclave:rl:{ip:e3b0c44...}:zset` (Sliding-window request timestamps & CSPRNG nonces)
- **Lockout Key:** `enclave:rl:{ip:e3b0c44...}:lock` (Hard lockout sentinel with millisecond TTL)
- **Watermark Key:** `enclave:rl:{ip:e3b0c44...}:wm` (Monotonic clock watermark with window TTL)
- **Violation Key:** `enclave:rl:{ip:e3b0c44...}:viol` (Sliding-window over-limit offense counter)

Because all four subkeys share the exact same `{ip:e3b0c44...}` hash tag, Redis Cluster hashes them to the **exact same hash slot** on the same master node. Other entities (e.g. `{ip:def567...}` or `{user:usr_123...}`) hash to different slots across the cluster, preserving full horizontal sharding.

### 3.2 Single-Invocation Lua Atomicity
The entire rate-limiting decision cycle executes inside a single atomic Lua script (`ATOMIC_SLIDING_WINDOW_LUA`):
1. **Lockout Check:** Inspects `KEYS[2]` (`lockKey`). If present, returns immediately with remaining lockout TTL (`status: 'RATE_LIMITED'`, `isLocked: true`).
2. **Server Time Acquisition:** Fetches Redis host wall-clock time via `redis.call('TIME')` (`redis_now_ms`).
3. **Clock Watermark & Rollback-Safe Clamping:** Evaluates `redis_now_ms` against `KEYS[3]` (`wmKey`). Clamps backward drift $\le 30\text{s}$ to the watermark, preventing score inversion. Rejects backward drift $> 30\text{s}$ as a clock anomaly.
4. **Window Pruning:** Executes `redis.call('ZREMRANGEBYSCORE', zset_key, '-inf', '(' .. (effective_now_ms - window_ms))`.
5. **Quota Evaluation:** Fetches `current_count = redis.call('ZCARD', zset_key)`. If `current_count + cost > max_allowed`:
   - Increments `KEYS[4]` (`violKey`) with TTL `window_ms`.
   - If `violations >= lockout_thresh`: activates hard lockout via `redis.call('SET', lock_key, 'locked', 'PX', lockout_ms)`.
   - Calculates `retry_after_sec` based on the oldest active element in `zset_key`.
   - Returns rate-limited outcome (`allowed = 0`).
6. **Atomic Admission:** Adds the request to `zset_key` via `redis.call('ZADD', zset_key, effective_now_ms, req_id)` and refreshes `PEXPIRE` to $2 \times \text{window\_ms}$. Clears transient violations.
7. **Structured Result:** Returns `{ allowed, remaining, retryAfterSec, isLocked, effectiveNowMs, currentCount, clockStatus }`.

### 3.3 Sequential Multi-Dimensional Enforcement & Conservative Accounting
When evaluating multiple dimensions (e.g. `[Account, Room, IP, Global]`):
- Functions sequentially evaluate each dimension using `evaluateRateLimitDimension()`.
- If dimension $i$ rejects, the pipeline halts immediately.
- Preceding dimensions that recorded an admitted attempt are documented in `overcountedDimensions: ['account']`. This is the documented, industry-standard **fail-safe conservative accounting** model: an entity attempting an operation that violates a subsequent quota has their attempt recorded against earlier quotas as well, preventing quota-gaming across dimensions.

---

## 4. Clock Handling & Watermark Semantics

| Clock Behavior | Scenario | Algorithmic Handling | System State & Safety |
| :--- | :--- | :--- | :--- |
| **Normal Forward Time** | $T_{\text{now}} \ge T_{\text{watermark}}$ | Advances watermark: `SET wmKey T_now PX (2 * window)` | Standard sliding window; zero drift. |
| **Moderate Backward Drift** | $T_{\text{now}} < T_{\text{watermark}}$ and $(T_{\text{wm}} - T_{\text{now}}) \le 30000\text{ms}$ | **Watermark Clamping:** Clamps $T_{\text{eff}} = T_{\text{watermark}}$. Scores remain monotonic without artificial $+1\text{ms}$ inflation. `clockClamped = true`. | ZSET score order preserved; identical timestamps supported via unique CSPRNG member nonces. |
| **Severe Backward Jump** | $(T_{\text{watermark}} - T_{\text{now}}) > 30000\text{ms}$ | Rejection: Returns `clockStatus = -1`, mapping to typed `INTERNAL_FAILURE`. | Protects against gross NTP configuration corruption; refuses to admit requests under untrusted clock state. |
| **Forward Clock Jump** | Clock leaps forward by $> 60\text{s}$ | Window start $T_{\text{eff}} - W$ advances cleanly; expired entries are pruned by `ZREMRANGEBYSCORE`. | Quota refreshed cleanly; no key corruption. |

---

## 5. Trusted Client IP Extraction Architecture

[`src/lib/trustedClientIp.ts`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/src/lib/trustedClientIp.ts) implements the strict ingress policy verified in Phase 7.1.1 and 7.1.2:
1. **Priority Hierarchy:**
   - **`x-vercel-forwarded-for`:** Verified platform header. Takes leftmost ingress IP.
   - **`x-real-ip`:** Vercel edge single-IP header.
   - **`x-forwarded-for`:** Fallback header. Takes **rightmost** entry (the peer connected directly to Vercel).
2. **Spoof Rejection:**
   - `CF-Connecting-IP`, `True-Client-IP`, `Fastly-Client-IP` are **completely ignored and discarded**.
3. **Ambiguous Ingress Handling:**
   - If trustworthy edge headers are absent or candidate IP fails strict validation: returns `{ ip: 'AMBIGUOUS_INGRESS_IP', isAmbiguous: true }`.
   - **Never falls back to `127.0.0.1`** (preventing shared localhost bucket collisions).
4. **Keyed HMAC-SHA256 Pseudonymization:**
   - `pseudonymizeClientIp(ip, secret)` produces a 32-character compact hex digest.
   - Plaintext IP addresses are never persisted in Redis keys or logs.
   - `AMBIGUOUS_INGRESS_IP` maps deterministically to `'ambiguous_ingress'`.
5. **Subnet Extraction:**
   - Extracts `/24` prefix for IPv4 (`198.51.100.0/24`) and `/48` prefix for IPv6 (`2001:db8:abcd::/48`) for subnet-level DDoS mitigation.

---

## 6. Verification Battery & Test Results

### 6.1 Trusted Client IP Unit Tests (`tests/trustedClientIp.test.ts`)
```
--- Running Trusted Client IP & Pseudonymization Tests ---
Test 1: IPv4 Validation & Octal Rejection
  ✔ IPv4 syntax and octal prevention verified
Test 2: IPv6 Validation & Format Checking
  ✔ IPv6 compression and bounds verified
Test 3: Port Stripping & Bracket Cleaning
  ✔ Port stripping and bracket normalization verified
Test 4: Ingress Header Priority on Vercel
Test 5: Rightmost Hop on X-Forwarded-For
Test 6: Spoofed CF-Connecting-IP & True-Client-IP Ignored
Test 7: Ambiguous Ingress & No 127.0.0.1 Fallback
Test 8: Keyed HMAC Pseudonymization
Test 9: Subnet Prefix Extraction
  ✔ All Trusted Client IP unit tests passed successfully!
```

### 6.2 Rate Limit Core Engine Tests (`tests/rateLimitEngine.test.ts`)
```
========================================================================
  ENCLAVE DISTRIBUTED RATE LIMITING CORE ENGINE TEST SUITE
========================================================================

--- PART 1: Redis Cluster Key-Slot Hash-Tag Compatibility ---
[TEST 1.1] Dimension-specific hash tags guarantee identical slot grouping
  ✔ All subkeys contain identical {hashtag} grouping, preventing CROSSSLOT errors

--- PART 2: Sliding-Window Boundaries & Exact Limits ---
[TEST 2.1] Exact limit boundary enforcement (1..3 allowed, 4 rejected)
  ✔ Requests 1..3 admitted; Request 4 rejected with retryAfter=60s

--- PART 3: Sliding-Window Expiration ---
[TEST 3.1] Advancing time past window duration restores quota
  ✔ Capacity restored cleanly after window elapsed

--- PART 4: Hard Lockout Triggering ---
[TEST 4.1] Repeated violations trigger lockout state
  ✔ Hard lockout triggered at threshold and persisted for 300 seconds

--- PART 5: Clock Rollback, Forward Jumps & Watermark Clamping ---
[TEST 5.1] Moderate backward clock drift (<= 30s) clamped to watermark
  ✔ 5-second backward drift safely clamped to watermark without score rollback
[TEST 5.2] Severe backward clock drift (> 30s) rejected as clock anomaly
  ✔ Severe backward drift (>30s) rejected conservatively
[TEST 5.3] Duplicate timestamps with unique members handled without collision
  ✔ Duplicate timestamps with unique CSPRNG members supported without collision

--- PART 6: Redis Outage & Fail-Closed Error Classification ---
[TEST 6.1] Network timeout maps to REDIS_UNAVAILABLE and allowed: false
  ✔ Network timeout fails closed with typed REDIS_UNAVAILABLE
[TEST 6.2] HTTP 500 server error maps to REDIS_UNAVAILABLE
  ✔ HTTP 500 error fails closed without in-memory fallback

--- PART 7: Sequential Multi-Dimensional Enforcement & Overcounting ---
[TEST 7.1] Dimension 1 records attempt; Dimension 2 rejects with overcountedDimensions
  ✔ Sequential evaluation halts on room rejection and documents account overcount

--- PART 8: Live Redis Concurrency & Cluster Test ---
[TEST 8.1] Real Upstash Redis Cluster Concurrency Burst (Promise.all)
  Live burst results: 5 Admitted, 10 Rejected (Total 15)
  ✔ Real Redis Cluster concurrency burst: Zero limit bypass detected (5/5 exact capacity)

========================================================================
  ALL RATE LIMITING CORE ENGINE TESTS COMPLETED WITH 100% PASS RATE
========================================================================
```

### 6.3 Master Test Suite Verification (`npm test`)
- Executed `npx tsx tests/runAllTests.ts`.
- Result: **ALL 24 TEST SUITES EXECUTED WITH 100% PASS RATE**.

### 6.4 TypeScript & Production Build Verification
- **Typecheck:** `npx tsc --noEmit` exited with code 0 (zero errors).
- **Production Build:** `npm run build` completed with code 0 in Turbopack. All 57 application routes compiled and prerendered cleanly.

---

## 7. Known Limitations & Scope Protections

1. **Non-Integration Boundary:**
   - In accordance with Phase 7.2.1 authorization, the engine is intentionally **not yet wired into live HTTP route handlers** (`/api/auth/*`, `/api/rooms/*`, `/api/admin/*`).
   - Route-level middleware integration will occur in Milestones 7.2.2, 7.2.3, and 7.2.4 upon separate authorization.
2. **REST API Pipeline Latency:**
   - In serverless production, each call to `evaluateRateLimitDimension` incurs an Upstash REST round trip (15–35ms).
   - In Milestone 7.2.2, multi-dimensional checks will optimize transport requests to minimize end-to-end latency.
3. **No Deployment Confirmation:**
   - **Zero code pushed to remote Git branches.**
   - **Zero production deployments executed.**
   - Live production (`https://enclave.vercel.app`) remains locked on commit `2fd49f9`.

---

## 8. Final Verdict

### Milestone Verdict
**`PHASE 7.2.1 COMPLETE — CORE ENGINE VERIFIED`**

### Authorization Request for Next Milestone
The core rate-limiting engine, trusted IP extraction, and test suites are verified and ready. Awaiting user instruction to proceed to **Phase 7.2.2 (Authentication, Registration & User Session Route Integration)**.
