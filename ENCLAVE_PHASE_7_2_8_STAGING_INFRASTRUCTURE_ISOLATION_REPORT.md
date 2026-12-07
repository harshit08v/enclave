# ENCLAVE — Phase 7.2.8: Staging Infrastructure Isolation & Deployment Hygiene Remediation Report

**Role:** Senior DevSecOps Engineer, Vercel Infrastructure Architect, Firebase Security Engineer, and Redis Reliability Engineer  
**Date:** December 4, 2026  
**Mode:** CONTROLLED INFRASTRUCTURE REMEDIATION  
**Baseline Production Commit:** `2fd49f9c8e6a7412595c17878a955bf68ba13010`  
**Previous Blocked Deployment:** `dpl_5bSP8kfaszF8nuSWoLYbJm4Xx91Z`  
**New Clean Preview Deployment ID:** `dpl_B5nPN53xNT8WQWriaeWNMJSc4fuM`  
**New Clean Preview URL:** `https://enclave-46gzy4cf5-trakson.vercel.app`  
**Production URL (Untouched):** `https://enclave.vercel.app` (`dpl_GvTYhfqpZW3YJGR6yhQheyLHWH1B`)

---

```
========================================================================================
FINAL VERDICT:
PHASE 7.2.8 BLOCKED — STAGING IS NOT SAFE
========================================================================================
```

## 1. Executive Summary

Within the bounds of authorized local and Vercel CLI access (and strictly preserving Production availability, Production Redis, Production Firebase, and Production secrets), the following remediations were **completed and verified**:

1. **Deployment Hygiene Remediated (`.vercelignore` Created):** Created [`.vercelignore`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/.vercelignore) excluding `.enclave-data/`, `.env*`, `ENCLAVE_*.md`, `tests/`, `scripts/`, `docs/`, `scratch/`, and `tsconfig.tsbuildinfo`. Local `.enclave-data/` (`audit.json`, `users.json`) was preserved untouched on disk. `npx vercel deploy --dry` confirmed the deployment payload dropped from `268` files (`5,343,519` bytes) to `184` files (`3,051,178` bytes) with `95` local/sensitive/test artifacts excluded.
2. **Preview-Only Pepper Configuration Persisted in Vercel:** Added `RATE_LIMIT_PEPPER_ACTIVE_ID` (`staging_v1`, Config) and a freshly generated 256-bit CSPRNG `RATE_LIMIT_PEPPER_ACTIVE_SECRET` (Secret, piped via `stdin`) scoped **strictly to Vercel `Preview`**.
3. **Clean Preview Artifact Deployed & Verified:** Deployed `dpl_B5nPN53xNT8WQWriaeWNMJSc4fuM` (`https://enclave-46gzy4cf5-trakson.vercel.app`) without CLI `-e` overrides (`184` files downloaded, Next.js build completed in `12s`, `status: ● Ready`, `HTTP 200 OK`, `X-Robots-Tag: noindex, nofollow`), while Production (`dpl_GvTYhfqpZW3YJGR6yhQheyLHWH1B` / `https://enclave.vercel.app`) remained completely untouched.

However, **genuine staging infrastructure isolation remains BLOCKED** because this environment has **no Upstash management access, no Firebase Console/CLI access, and no Brevo management access** to provision isolated external staging backends, and Vercel CLI cannot safely split existing single-record `Production, Preview` variables without risking Production downtime:

- **Redis Isolation Blocked:** Vercel `Preview` still inherits the shared `Production, Preview` `UPSTASH_REDIS_REST_URL` / `ENCLAVE_REDIS_REST_URL` (`one-oarfish...`).
- **Firebase & Brevo Isolation Blocked:** Vercel `Preview` still inherits `Production, Preview` `FIREBASE_PROJECT_ID`, `NEXT_PUBLIC_FIREBASE_*` (`enclave-1cd2f`), and `BREVO_API_KEY`. Additionally, `src/lib/firebaseClient.ts` and `src/lib/serverAuth.ts` contain hardcoded `'enclave-1cd2f'` production fallbacks.
- **Canonical URL Isolation Blocked:** `APP_URL`, `APP_BASE_URL`, and `NEXT_PUBLIC_APP_URL` remain shared `Production, Preview` variables set to `"https://enclave.vercel.app"`, causing `getAppBaseUrl()` in `src/lib/serverEmail.ts` to emit production links.

Per Section 9 & Section 10 rules, no destructive smoke tests were executed and staging remains marked **NOT SAFE**.

---

## 2. Environment-Variable Scope Audit (`npx vercel env ls`)

Re-inspected after Preview pepper remediation (no secret values printed):

| Variable Name | Type | Environments Scope | Status |
| :--- | :--- | :--- | :--- |
| `RATE_LIMIT_PEPPER_ACTIVE_ID` | Config | **`Preview` only** | **REMEDIATED** (`staging_v1`, 35s prior to deploy) |
| `RATE_LIMIT_PEPPER_ACTIVE_SECRET` | Secret | **`Preview` only** | **REMEDIATED** (256-bit CSPRNG staging key via stdin) |
| `UPSTASH_REDIS_REST_URL` | Secret | `Production, Preview` (52d ago) | **BLOCKED** — shared with Production |
| `UPSTASH_REDIS_REST_TOKEN` | Secret | `Production, Preview` (52d ago) | **BLOCKED** — shared with Production |
| `ENCLAVE_REDIS_REST_URL` | Secret | `Production, Preview` (52d ago) | **BLOCKED** — shared with Production |
| `ENCLAVE_REDIS_REST_TOKEN` | Secret | `Production, Preview` (52d ago) | **BLOCKED** — shared with Production |
| `FIREBASE_PROJECT_ID` | Secret | `Production, Preview` (52d ago) | **BLOCKED** — shared with Production (`enclave-1cd2f`) |
| `NEXT_PUBLIC_FIREBASE_*` (7 vars) | Config | `Production, Preview` (52d ago) | **BLOCKED** — shared with Production (`enclave-1cd2f`) |
| `BREVO_API_KEY` | Secret | `Production, Preview` (52d ago) | **BLOCKED** — shared with Production |
| `BREVO_SENDER_EMAIL` / `BREVO_SENDER_NAME` | Secret | `Production, Preview` (52d ago) | **BLOCKED** — shared with Production |
| `APP_URL` / `APP_BASE_URL` / `NEXT_PUBLIC_APP_URL` | Config | `Production, Preview` (52d ago) | **BLOCKED** — shared; resolves to `https://enclave.vercel.app` |
| `ENCLAVE_ADMIN_USERNAME` / `ENCLAVE_ADMIN_PASSWORD` | Secret | `Production, Preview` (52d ago) | **BLOCKED** — shared with Production |

*Note on Vercel CLI Constraint:* All 20 pre-existing variables exist as single multi-target records bound to `Production, Preview`. Modifying or removing a shared record via `vercel env rm` / `vercel env update` without splitting target scopes in the Vercel Dashboard/API risks mutating or dropping `Production` credentials.

---

## 3. Redis Isolation & Consumer Audit (Section 2)

### 3.1 Code-Level Consumer & Fail-Closed Audit
Inspected every Redis consumer in `src/`:
- **`src/lib/rateLimitEngine.ts` (`createDefaultRedisTransport`, lines 239–252):** Reads `ENCLAVE_REDIS_REST_URL || UPSTASH_REDIS_REST_URL` and `ENCLAVE_REDIS_REST_TOKEN || UPSTASH_REDIS_REST_TOKEN`. Throws `[RATE_LIMIT_ERROR] Redis REST credentials not configured in environment.` when missing; `authRateLimiter.ts` converts missing/unreachable Redis into fail-closed HTTP `503`. Zero hardcoded fallback URLs.
- **`src/lib/serverAccountAdminAdapter.ts` (`getAccountAdminStoreAdapter`, lines 1112–1133):** Throws `[ENCLAVE PRODUCTION CRITICAL]` when `NODE_ENV === 'production'` (true on both Vercel Production and Vercel Preview builds) and Redis env vars are missing. Refuses `InMemoryAccountAdminStoreAdapter` fallback.
- **`src/lib/serverRoomAdapter.ts` (`getRoomStoreAdapter`, lines 1493–1514 & `consumeNonce`, lines 1431–1446):** Throws `[ENCLAVE PRODUCTION CRITICAL]` when `NODE_ENV === 'production'` and Redis env vars are missing. `consumeNonce()` fails closed in `NODE_ENV === 'production'` on Redis error.
- **Admin & Room Consumers (`serverAdminStore.ts`, `serverAuditStore.ts`, `serverSecurityStore.ts`, `serverSettingsStore.ts`, `serverUserStore.ts`, `serverRoomStore.ts`, `src/app/api/admin/*`, `src/app/api/rooms/*`):** All delegate strictly through `getAccountAdminStoreAdapter()` or `getRoomStoreAdapter()`. Zero independent Redis connections or fallback endpoints exist.

### 3.2 Provisioning & Environment Blocker
- `Get-Command` confirmed no `upstash` CLI exists; `npx vercel integration list` returned `No resources found.` (Upstash is configured outside Vercel Marketplace Integrations).
- Consequently, no staging Upstash Redis database could be provisioned programmatically, and Vercel `Preview` still receives the production Upstash credentials (`one-oarfish...`). **Production Redis was NOT flushed, queried destructively, or modified.**

---

## 4. Firebase & Email Isolation Audit (Section 3)

### 4.1 Firebase Findings
- **External Blocker:** No `firebase` CLI or GCP/Firebase Console credentials exist in this environment to provision an isolated staging Firebase project. Preview shares `enclave-1cd2f` with Production.
- **Code-Level Fallback Finding Identified:**
  - `src/lib/firebaseClient.ts` (lines 26–34) contains hardcoded fallback literals pointing to Production Firebase (`apiKey: ... || 'AIzaSy...'`, `authDomain: ... || 'enclave-1cd2f.firebaseapp.com'`, `projectId: ... || 'enclave-1cd2f'`, etc.).
  - `src/lib/serverAuth.ts` (line 13) contains `const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || 'enclave-1cd2f';`.
  - These hardcoded fallbacks must be removed (fail closed when env vars are missing in `NODE_ENV=production`) once staging Firebase env vars are provisioned, so Preview can never silently validate or mint against `enclave-1cd2f`.

### 4.2 Brevo Email Findings
- **External Blocker:** Preview shares `BREVO_API_KEY`, `BREVO_SENDER_EMAIL`, and `BREVO_SENDER_NAME` with Production. No dedicated staging Brevo key or sandbox transport is configured.
- Because full Firebase and Brevo isolation could not be established, **zero registration, password-reset, or verification-email dispatch tests were executed**.

---

## 5. Canonical URL Isolation Audit (Section 4)

Inspected all URL builders, email templates, OAuth helpers, and API routes:
- **`src/lib/serverEmail.ts` (`getAppBaseUrl`, lines 33–53):** Evaluates `process.env.APP_URL || process.env.APP_BASE_URL || process.env.NEXT_PUBLIC_APP_URL` *before* `process.env.VERCEL_URL` and request headers.
  - Because `APP_URL`, `APP_BASE_URL`, and `NEXT_PUBLIC_APP_URL` are currently shared `Production, Preview` variables holding `"https://enclave.vercel.app"`, `/api/auth/register` (line 100), `/api/auth/reset-password` (line 70), `/api/auth/verify-email` (line 120), `renderVerificationEmail` (line 140), and `renderPasswordResetEmail` (line 371) all emit `https://enclave.vercel.app` links even when invoked on a Preview deployment!
- **`src/lib/firebaseClient.ts` (line 210):** Browser error helper uses `window.location.hostname` client-side with `'enclave.vercel.app'` fallback only during SSR.
- **SEO / Canonical Metadata (`src/app/layout.tsx`, `robots.ts`, `sitemap.ts`, marketing/legal pages):** Reference `https://enclave.vercel.app` (acceptable for canonical SEO with `X-Robots-Tag: noindex, nofollow` on Preview, though `robots.ts` and `sitemap.ts` read `NEXT_PUBLIC_APP_URL`).

---

## 6. Pepper Configuration Verification (Section 5)

- Added `RATE_LIMIT_PEPPER_ACTIVE_ID="staging_v1"` (Config) and a 256-bit CSPRNG `RATE_LIMIT_PEPPER_ACTIVE_SECRET` (Secret via `stdin`) scoped **strictly to `Preview`** in `trakson/enclave`.
- `RATE_LIMIT_PEPPER_PREVIOUS_ID` and `RATE_LIMIT_PEPPER_PREVIOUS_SECRET` are intentionally unset on Preview baseline (configured only during rotation rehearsals).
- Verified `getPepperRotationConfig()` in `src/lib/trustedClientIp.ts` (lines 237–246) throws `[PEPPER_ERROR]` (failing closed with HTTP `503`) if `RATE_LIMIT_PEPPER_ACTIVE_SECRET` is missing in `NODE_ENV=production` or if version tags violate `^[a-zA-Z0-9_-]{1,16}$`.
- Production secrets were **never copied or rotated**.

---

## 7. Deployment Hygiene (`.vercelignore` & `.gitignore`) (Section 6)

### 7.1 `.gitignore` Review
- `.gitignore` lines 34–45 already ignore `.env*` (`!.env.example`), `.vercel`, `*.tsbuildinfo`, and `.enclave-data/`.
- `git ls-files .enclave-data` returned empty (confirmed untracked by Git).
- `.enclave-data/audit.json` (`332,932` bytes) and `.enclave-data/users.json` (`534,986` bytes) remain preserved locally on disk.

### 7.2 `.vercelignore` Created & Bundle Verified
Created [`.vercelignore`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/.vercelignore) excluding `.enclave-data/`, `.env`, `.env.*` (`!.env.example`), `*.pem`, `ENCLAVE_*.md`, `tests/`, `scripts/`, `docs/`, `scratch/`, `coverage/`, `*.log`, `tsconfig.tsbuildinfo`, `.git`, `.next`, `.vercel`, and `.DS_Store`.

`npx vercel deploy --dry` comparison:
- **Before `.vercelignore`:** `268` files, `5,343,519` bytes (bundled `.enclave-data\audit.json`, `.enclave-data\users.json`, all `ENCLAVE_*.md`, `tests/`, `scripts/`, `docs/`).
- **After `.vercelignore`:** `184` files, `3,051,178` bytes, `95` excluded files explicitly listed under `"ignored"`, zero `.enclave-data/`, zero `.env.local`, zero `ENCLAVE_*.md` audit reports in `"directories"` or uploaded file list.

---

## 8. Fresh Preview Deployment & Production Non-Interference (Section 7)

### 8.1 Fresh Preview Verification
- **Command:** `npx vercel deploy --yes` (Preview target, no `-e` overrides)
- **Deployment ID:** `dpl_B5nPN53xNT8WQWriaeWNMJSc4fuM`
- **Preview URL:** `https://enclave-46gzy4cf5-trakson.vercel.app`
- **Inspector URL:** `https://vercel.com/trakson/enclave/B5nPN53xNT8WQWriaeWNMJSc4fuM`
- **Build Result:** `Downloading 184 deployment files...`, compiled cleanly (`✓ Compiled successfully in 2.1s`, TypeScript `3.7s`, `57` routes generated, Build completed in `12s`), `status: ● Ready`, `target: preview`.
- **Non-Mutating Runtime Check:** `curl.exe -s -I https://enclave-46gzy4cf5-trakson.vercel.app/` returned `HTTP/1.1 200 OK` with `X-Robots-Tag: noindex, nofollow`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Strict-Transport-Security`.
- **No destructive smoke tests were executed.**

### 8.2 Production Non-Interference Evidence
- `npx vercel inspect https://enclave.vercel.app` confirmed Production remains unchanged on:
  - **Deployment ID:** `dpl_GvTYhfqpZW3YJGR6yhQheyLHWH1B`
  - **Deployment URL:** `https://enclave-5otdeyeil-trakson.vercel.app`
  - **Created:** `Sun Nov 22 2026 20:41:50 GMT+0530`
  - **Aliases:** `https://enclave-rust.vercel.app`, `https://enclave-trakson.vercel.app` (and `https://enclave.vercel.app`).

---

## 9. Remaining Blockers & Exact Operator Remediation Steps

To transition from `BLOCKED` to `ISOLATED`:
1. **Provision Dedicated Staging Upstash Redis DB:** Create a separate Upstash Redis database (`enclave-staging`) in the Upstash Console and record its REST URL & token.
2. **Provision Dedicated Staging Firebase Project & Brevo Setup:** Create `enclave-staging` in Firebase Console (adding `*.vercel.app` or a fixed staging alias to Authorized Domains) and configure a staging Brevo key/sandbox or test-only recipient restriction.
3. **Split Shared `Production, Preview` Env Vars in Vercel Dashboard:**
   - Scope existing production values strictly to **Production** (uncheck `Preview`).
   - Add **Preview**-only records for `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `ENCLAVE_REDIS_REST_URL`, `ENCLAVE_REDIS_REST_TOKEN`, `FIREBASE_PROJECT_ID`, `NEXT_PUBLIC_FIREBASE_*`, `BREVO_*`, `ENCLAVE_ADMIN_*`, and set `APP_URL`, `APP_BASE_URL`, `NEXT_PUBLIC_APP_URL` to a dedicated staging alias (e.g., `https://staging-enclave.vercel.app`) or remove them from `Preview` so `VERCEL_URL` resolves automatically.
4. **Remove Hardcoded `enclave-1cd2f` Fallbacks in Code:** Update `src/lib/firebaseClient.ts` (lines 26–34) and `src/lib/serverAuth.ts` (line 13) to fail closed when env vars are missing in `NODE_ENV=production` rather than defaulting to `enclave-1cd2f`.
5. **Re-Deploy Preview & Run Phase 7.2.7/7.2.8 Verification:** Deploy a fresh Preview artifact against the isolated staging backends before running any mutating smoke tests.

---

## 10. Final Verdict

```
========================================================================================
FINAL VERDICT:
PHASE 7.2.8 BLOCKED — STAGING IS NOT SAFE
========================================================================================
```
