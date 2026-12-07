# ENCLAVE — Phase 7.2.7: Controlled Staging Deployment & Production-Parity Smoke Verification Report

**Role:** Senior Release Engineer, Application Security Engineer, and Vercel Infrastructure Engineer  
**Date:** December 4, 2026  
**Authorization Scope:** STAGING DEPLOYMENT ONLY (Zero production deployments, zero production secret rotations, zero git commits/pushes)  
**Target Production URL (Untouched):** `https://enclave.vercel.app`  
**Staging Preview URL:** `https://enclave-f7z66qlrb-trakson.vercel.app`  
**Staging Deployment ID:** `dpl_5bSP8kfaszF8nuSWoLYbJm4Xx91Z`

---

```
========================================================================================
FINAL VERDICT:
STAGING DEPLOYMENT BLOCKED — SOURCE OR INFRASTRUCTURE MISMATCH
========================================================================================
```

## 1. Executive Summary & Blocker Determination

A controlled staging deployment of the Phase 7.2.1–7.2.5 working tree was executed via Vercel CLI (`target: preview`) without altering `https://enclave.vercel.app` or any production deployment/alias. Build completion, route availability, security headers, unauthenticated fail-closed session guards, and runtime logs were verified cleanly on `https://enclave-f7z66qlrb-trakson.vercel.app`.

However, **staging isolation checks failed on critical infrastructure boundaries**, triggering an immediate **STOP** prior to any destructive or state-mutating smoke tests:

1. **Shared Production Redis Database (CRITICAL BLOCKER):** Vercel `Preview` and `Production` environments share the exact same single `UPSTASH_REDIS_REST_URL` / `ENCLAVE_REDIS_REST_URL` (`one-oarfish...`) and tokens (`48d ago`, scoped jointly to `Production, Preview`). Neither `src/lib/rateLimitEngine.ts` (`enclave:rl:{...}`), `src/lib/serverAccountAdminAdapter.ts` (`enclave:user:*`, `enclave:user_session:*`), nor `src/lib/serverRoomAdapter.ts` (`enclave:room:*`) isolates keys by environment or namespace. Running login rate-limit exhaustion, registration, OTP brute-force, password reset, session revocation, or pepper-rollback tests against `https://enclave-f7z66qlrb-trakson.vercel.app` would **mutate Production Redis**.
2. **Shared Production Firebase & Brevo + Production Canonical URLs (INFRASTRUCTURE MISMATCH):** `Preview` shares `FIREBASE_PROJECT_ID` / `NEXT_PUBLIC_FIREBASE_PROJECT_ID` (`enclave-1cd2f`), `BREVO_API_KEY`, and `ENCLAVE_ADMIN_*` with `Production`. Worse, `APP_URL`, `APP_BASE_URL`, and `NEXT_PUBLIC_APP_URL` in `Preview` resolve to `https://enclave.vercel.app` instead of a staging hostname.
3. **Missing Project-Level Pepper Configuration:** Neither `RATE_LIMIT_PEPPER_ACTIVE_ID` nor `RATE_LIMIT_PEPPER_ACTIVE_SECRET` is configured in Vercel project environment variables for `Preview` or `Production`; they existed on `dpl_5bSP8kfaszF8nuSWoLYbJm4Xx91Z` only via per-deployment CLI `-e` flags.
4. **Source State & Deployment Packaging Hygiene (SOURCE MISMATCH):** All Phase 7.2.1–7.2.5 changes exist **only as uncommitted local working-tree edits** atop `HEAD` (`2fd49f9c8e6a7412595c17878a955bf68ba13010`), and local `.enclave-data/` test artifacts (`users.json`, `audit.json`) were bundled into the Vercel CLI upload because `.vercelignore` is absent.

In accordance with the strict prohibition (*"Never run destructive tests against production Redis"* and *"If this cannot be guaranteed, STOP and report the blocker"*), state-mutating authentication, rate-limiting, and pepper-rollback tests were **halted** and staging verification is formally **BLOCKED** pending isolated staging infrastructure.

---

## 2. Git & Source-Tree Resolution (Section 1)

### 2.1 Repository Identity
- **Current Branch:** `main` (tracking `origin/main`)
- **Local `git rev-parse HEAD`:** `2fd49f9c8e6a7412595c17878a955bf68ba13010` (`fix(security): phase 6.1 link secret enforcement and first-contact identity verification`, Sun Nov 22 2026)
- **Production Baseline Commit:** `2fd49f9c8e6a7412595c17878a955bf68ba13010`
- **Commit State of Phase 7.2.1–7.2.5:** **Uncommitted** — exists strictly in the local working tree.

### 2.2 Complete Working-Tree File Inventory (`git status -s`)
- **Modified Tracked Files (8 files, `+156 / -83` lines via `git diff --stat`):**
  - `src/app/api/auth/google/route.ts`
  - `src/app/api/auth/login/route.ts`
  - `src/app/api/auth/register/route.ts`
  - `src/app/api/auth/reset-password/route.ts`
  - `src/app/api/auth/verify-email/route.ts`
  - `src/app/api/user/sessions/route.ts`
  - `src/lib/serverUserStore.ts`
  - `tests/runAllTests.ts`
- **Untracked Source, Test & Script Files (8 files):**
  - `src/lib/rateLimitEngine.ts`
  - `src/lib/trustedClientIp.ts`
  - `src/lib/authRateLimiter.ts`
  - `tests/rateLimitEngine.test.ts`
  - `tests/trustedClientIp.test.ts`
  - `tests/authRateLimiter.test.ts`
  - `tests/phase724Remediation.test.ts`
  - `scripts/testProductionSmoke.ts`
- **Untracked Phase Audit/Architecture Reports (10 files):**
  - `ENCLAVE_PHASE_6_6_FINAL_PRODUCTION_SECURITY_VERIFICATION.md`
  - `ENCLAVE_PHASE_7_1_DISTRIBUTED_RATE_LIMITING_ARCHITECTURE.md`
  - `ENCLAVE_PHASE_7_1_1_ARCHITECTURE_CORRECTIONS.md`
  - `ENCLAVE_PHASE_7_1_2_FINAL_ARCHITECTURE_GATE.md`
  - `ENCLAVE_PHASE_7_2_1_CORE_ENGINE_IMPLEMENTATION_REPORT.md`
  - `ENCLAVE_PHASE_7_2_2_AUTH_RATE_LIMIT_INTEGRATION_REPORT.md`
  - `ENCLAVE_PHASE_7_2_3_AUTH_RATE_LIMIT_ADVERSARIAL_VERIFICATION_REPORT.md`
  - `ENCLAVE_PHASE_7_2_4_TIMING_AND_PEPPER_REMEDIATION_REPORT.md`
  - `ENCLAVE_PHASE_7_2_5_INDEPENDENT_REMEDIATION_VERIFICATION_REPORT.md`
  - `ENCLAVE_PHASE_7_2_6_PRODUCTION_RELEASE_READINESS_REPORT.md`
- **Deleted Tracked Files:** `0`

### 2.3 Unrelated Modifications & Deployment Method Assessment
- **Scope Verification:** `git diff --name-only 2fd49f9c8e6a7412595c17878a955bf68ba13010` returned zero matches across `rooms`, `relay`, `signaling`, `presence`, `media`, `turn`, `guest`, and `admin`.
- **Deployment Method Selected:** `npx vercel deploy -e RATE_LIMIT_PEPPER_ACTIVE_ID=staging_v1 -e RATE_LIMIT_PEPPER_ACTIVE_SECRET=<staging-only-value> --yes` (without `--prod`).
  - Why: A Git-triggered deployment would only build committed `HEAD` (`2fd49f9c`) and omit the uncommitted Phase 7.2.1–7.2.5 working tree. Direct CLI preview deployment uploaded the exact local workspace (`268` files, `5,343,519` bytes verified via `vercel deploy --dry`).
- **Source Packaging Caveat Observed (`vercel deploy --dry`):**
  - Because no `.vercelignore` file exists, Vercel CLI bundled `.enclave-data/` (`audit.json` = `332,932` bytes; `users.json` = `534,986` bytes generated during local test runs) into the deployment archive. (Note: In Vercel runtime with Redis credentials set, Redis adapters take precedence over file storage, but local test artifacts must be excluded via `.vercelignore` before any production promotion.)

---

## 3. Staging Isolation Audit (Section 2)

| Isolation Requirement | Status | Observed Evidence |
| :--- | :--- | :--- |
| **Correct Vercel project & staging target** | **PASS** | Project `trakson/enclave` (`prj_w7S1HRUnNbBA28jBwwCc7JMB4rgd`); deployment `target: preview`. |
| **Staging URL separate from production** | **PASS** | Staging: `https://enclave-f7z66qlrb-trakson.vercel.app` vs Production: `https://enclave.vercel.app` (`enclave-rust.vercel.app`, `enclave-trakson.vercel.app`). |
| **Production aliases & deployments unchanged** | **PASS** | `npx vercel inspect https://enclave.vercel.app` confirms production remains on `dpl_GvTYhfqpZW3YJGR6yhQheyLHWH1B` (`https://enclave-5otdeyeil-trakson.vercel.app`, created `Sun Nov 22 2026 20:41:50 GMT+0530`). `npx vercel alias ls` confirms `enclave.vercel.app -> enclave-5otdeyeil-trakson.vercel.app`. |
| **No production pepper exposed in logs/output** | **PASS** | Project env vars contain no production `RATE_LIMIT_PEPPER_ACTIVE_SECRET`; staging deployment used an isolated dummy value (`staging_v1`) passed at deployment time and omitted from reports. |
| **Staging env vars configured independently** | **FAIL** | `npx vercel env ls` shows all 20 project variables are shared entries assigned to `Production, Preview` (`48d ago`). `npx vercel env pull --environment=preview` confirmed `APP_URL`, `APP_BASE_URL`, and `NEXT_PUBLIC_APP_URL` resolve to `"https://enclave.vercel.app"` in Preview! `RATE_LIMIT_PEPPER_ACTIVE_*` are absent from project env vars. |
| **Redis staging DB or namespace isolated** | **FAIL (BLOCKER)** | Preview and Production share the exact same Upstash Redis URL (`one-oarfish...`) and token. Codebase (`rateLimitEngine.ts`, `serverAccountAdminAdapter.ts`, `serverRoomAdapter.ts`) hardcodes `enclave:rl:*`, `enclave:user:*`, `enclave:user_session:*`, and `enclave:room:*` with no `VERCEL_ENV` or namespace prefixing. |
| **Firebase config appropriate for staging** | **FAIL** | Preview inherits Production Firebase `enclave-1cd2f` (`enclave-1cd2f.firebaseapp.com`), sharing the production user/token namespace and OAuth origin configuration. |

---

## 4. Deployment & Non-Mutating Verification (Section 3 & Read-Only Checks)

### 4.1 Deployment Artifact & Build Verification
- **Deployment ID:** `dpl_5bSP8kfaszF8nuSWoLYbJm4Xx91Z`
- **Staging Preview URL:** `https://enclave-f7z66qlrb-trakson.vercel.app`
- **Inspector URL:** `https://vercel.com/trakson/enclave/5bSP8kfaszF8nuSWoLYbJm4Xx91Z`
- **Ready State:** `● Ready` (created `Mon Nov 30 2026 20:39:03 GMT+0530`, build duration `28s`, post-build `36s`, Next.js `16.3.8` Turbopack, TypeScript `9.1s`, `57` routes generated, `bom1` Serverless functions).
- **Source Identity Verification:**
  - `VERCEL_GIT_COMMIT_SHA=""` (expected for CLI working-tree upload; source archive confirmed via `vercel deploy --dry` containing `src/lib/rateLimitEngine.ts`, `src/lib/trustedClientIp.ts`, `src/lib/authRateLimiter.ts`, modified auth routes, and `src/lib/serverUserStore.ts`).

### 4.2 Non-Mutating Live Runtime Checks Executed
Only strictly read-only endpoints guaranteed NOT to write to Redis, Firebase, or Brevo were executed against `https://enclave-f7z66qlrb-trakson.vercel.app`:

| Check | Method & Endpoint | Observed HTTP Result | Verified Behavior |
| :--- | :--- | :--- | :--- |
| **Homepage & headers** | `HEAD /`, `GET /` | `200 OK` | `X-Robots-Tag: noindex, nofollow` (confirming `VERCEL_ENV=preview`), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Strict-Transport-Security: max-age=63072000; includeSubDomains; preload`, `Referrer-Policy: strict-origin-when-cross-origin`, strict CSP. |
| **Auth UI routes** | `GET /login`, `/signup`, `/reset-password`, `/verify-email` | `200 OK` | All auth pages render cleanly on Preview (`X-Vercel-Cache: HIT/PRERENDER`). |
| **App, Security, Admin UI** | `GET /app`, `/security`, `/admin/login` | `200 OK` | Existing application and admin routes remain accessible and intact. |
| **Session list unauth guard** | `GET /api/user/sessions` (no Bearer token) | `401 Unauthorized` | Returns `{"error":"Authentication required. No Bearer token provided."}` before rate-limiter/Redis invocation (`src/app/api/user/sessions/route.ts` lines 14–17). |
| **Session revoke unauth guard** | `POST /api/user/sessions` (no Bearer token) | `401 Unauthorized` | Returns `{"error":"Authentication required. No Bearer token provided."}` — unauthenticated requests cannot list or revoke another user's sessions. |
| **Login method guard** | `GET /api/auth/login` | `405 Method Not Allowed` | Confirms `POST`-only handler contract. |
| **Vercel runtime logs** | `vercel logs dpl_5bSP8kfaszF8nuSWoLYbJm4Xx91Z` | `10` log entries (`info`) | Confirmed `◇` static and `λ` serverless (`bom1`) route execution across all 10 requests with zero 500 errors or env-var crashes. |

---

## 5. Staging Smoke Test Coverage Matrix (Section 4)

Because staging shares Production Redis (`one-oarfish`), Production Firebase (`enclave-1cd2f`), and Production Brevo, **state-mutating smoke tests were explicitly NOT executed** to obey the strict zero-mutation rule on production Redis.

| Category | Test Case | Execution Status | Reason / Evidence |
| :--- | :--- | :--- | :--- |
| **Auth** | Unauthenticated session list/revoke rejection (`401`) | **PASS (Live Staging)** | `GET`/`POST /api/user/sessions` returned `401 Unauthorized` without touching Redis. |
| **Auth** | Auth UI routes (`/login`, `/signup`, `/reset-password`, `/verify-email`) | **PASS (Live Staging)** | All returned `200 OK` with `noindex, nofollow` preview headers. |
| **Auth** | Existing account login (valid & invalid password) | **BLOCKED ON STAGING** | `POST /api/auth/login` writes `account_login` (`enclave:rl:{account_login:<sha256>}:zset`) directly into shared Production Redis. Verified locally only in Phase 7.2.4/7.2.5. |
| **Auth** | Nonexistent account login timing check | **BLOCKED ON STAGING** | Same as above: `POST /api/auth/login` writes rate-limit counters to shared Production Redis. |
| **Auth** | Registration & email verification | **BLOCKED ON STAGING** | Writes `enclave:user:*` to shared Production Redis and dispatches email via shared Production Brevo with `APP_URL=https://enclave.vercel.app`. |
| **Auth** | Google authentication | **BLOCKED ON STAGING** | Shares Production Firebase `enclave-1cd2f` and mutates shared user/rate-limit stores in Production Redis. |
| **Auth** | Password reset & session listing/revocation (authenticated) | **BLOCKED ON STAGING** | Mutates shared Production Redis session/token keys and triggers Production Brevo emails. |
| **Rate Limiting** | Login boundary, registration boundary, OTP brute-force, `429` + `Retry-After` | **BLOCKED ON STAGING** | Intentionally exhausting counters/lockouts (`enclave:rl:*`) would write active rate-limit locks into Production Redis. |
| **Rate Limiting** | Redis outage → HTTP `503` on live staging | **BLOCKED ON STAGING** | Cannot safely break shared project `ENCLAVE_REDIS_REST_URL` on Preview without staging isolation / dedicated staging env config. |
| **Pepper Continuity** | Active/previous compatibility, mixed-version, staging rollback rehearsal | **BLOCKED ON STAGING** | Re-deploying preview with `v2/v1` and running burst traffic writes keys into shared Production Redis (`account_login` keys are unpeppered). |
| **Security** | No auth secrets or HMAC peppers in staging build/runtime logs | **PASS (Live Staging)** | Verified across `vercel deploy` output and `vercel logs dpl_5bSP8kfaszF8nuSWoLYbJm4Xx91Z`. |
| **Security** | Pseudonymized rate-limit identities & unauth session protection | **PASS (Code + Partial Live)** | Live unauth `401` verified; code & unit/Upstash integration verified in Phases 7.2.4–7.2.6. |

---

## 6. Regression & Scope Confirmation (Section 5)

Verified via `git diff --name-only 2fd49f9c8e6a7412595c17878a955bf68ba13010` and `vercel deploy` build route manifest:
- **Room lifecycle (`src/app/api/rooms`, `src/lib/serverRoomAdapter.ts`):** Unchanged.
- **Relay & WebRTC (`/api/rooms/[roomId]/relay`):** Unchanged.
- **Presence & Media (`/api/rooms/[roomId]/presence`, `/media`, `/media/consume`):** Unchanged.
- **TURN (`/api/rooms/[roomId]/turn`):** Unchanged.
- **Guest Mode:** Absent (no Guest Mode changes in working tree or routes).
- **Admin functionality (`/admin/*`, `/api/admin/*`):** Unchanged.

---

## 7. Staging-Only Rollback Plan & Rehearsal Status (Section 6)

### 7.1 Staging Rollback Procedure (Verified Non-Destructive to Production)
Since `dpl_5bSP8kfaszF8nuSWoLYbJm4Xx91Z` has `target: preview` and no custom/production alias, rolling back staging requires zero changes to `https://enclave.vercel.app`:
1. Prior Preview baseline deployment remains intact in Vercel: `https://enclave-f9z6evy26-trakson.vercel.app` (or any prior preview URL from `vercel ls enclave`).
2. Re-pointing a dedicated staging alias (once configured, e.g., `staging-enclave.vercel.app`) uses:
   ```bash
   npx vercel alias set <previous-staging-deployment-url> <staging-alias>
   ```
3. Deleting or retiring a defective staging preview deployment without affecting production:
   ```bash
   npx vercel rm enclave-f7z66qlrb-trakson.vercel.app --yes
   ```
4. **Live Rehearsal Status:** A live staging rollback with active rate-limit verification could not be executed because the Preview environment is bound to Production Redis and lacks a dedicated staging alias/database.

---

## 8. Unresolved Blockers & Concrete Remediation Checklist to Unblock Staging

Before Phase 7.2.7 can achieve `STAGING DEPLOYMENT VERIFIED — PRODUCTION REVIEW MAY BEGIN`, the following infrastructure and source-state items must be resolved:

1. **Provision Isolated Staging Redis & Configure Preview Env Vars Independently:**
   - Provision a dedicated Upstash Redis database for `Preview` (staging) and scope `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `ENCLAVE_REDIS_REST_URL`, and `ENCLAVE_REDIS_REST_TOKEN` **separately** for `Preview` vs `Production` in Vercel (and/or add environment key prefixing when `VERCEL_ENV !== 'production'`).
2. **Isolate Staging App URLs, Firebase, and Brevo:**
   - Update `APP_URL`, `APP_BASE_URL`, and `NEXT_PUBLIC_APP_URL` in Vercel `Preview` to match the dedicated staging domain/alias instead of `https://enclave.vercel.app`.
   - Provision a staging Firebase project (or explicitly configure staging authorized domains / test users) and isolated Brevo sender/sandbox configuration for `Preview`.
3. **Configure Project-Level HMAC Peppers (Preview & Production):**
   - Add `RATE_LIMIT_PEPPER_ACTIVE_ID` (e.g., `v1`) and high-entropy `RATE_LIMIT_PEPPER_ACTIVE_SECRET` separately to Vercel `Preview` and `Production` environments so deployments do not depend on ad-hoc CLI `-e` flags (and do not fail closed with HTTP 503 if redeployed via Git).
4. **Clean Up Source Packaging & Commit Reviewed Branch (When Authorized):**
   - Add `.vercelignore` excluding `.enclave-data/`, local scratch/test outputs, and `.env*` so `users.json`/`audit.json` test fixtures are never bundled into Vercel uploads.
   - Commit the reviewed Phase 7.2.1–7.2.5 changes to a dedicated release/staging Git branch (once explicitly authorized) so Vercel Git provenance (`VERCEL_GIT_COMMIT_SHA`) matches the deployed artifact.
5. **Re-Run Complete Phase 7.2.7 Smoke & Rollback Battery on Isolated Staging:**
   - Execute all Section 4 Auth, Rate Limiting (`429` + `503` Redis outage), Pepper Rotation (`v1` -> `v2` with `previous=v1` -> rollback), and Security checks against the isolated staging deployment.

---

## 9. Final Verdict

```
========================================================================================
FINAL VERDICT:
STAGING DEPLOYMENT BLOCKED — SOURCE OR INFRASTRUCTURE MISMATCH
========================================================================================
```

Production (`https://enclave.vercel.app` @ `dpl_GvTYhfqpZW3YJGR6yhQheyLHWH1B`, commit `2fd49f9c8e6a7412595c17878a955bf68ba13010`) remains **100% untouched**, production peppers were **not rotated**, and **no destructive tests were run against production Redis**.
