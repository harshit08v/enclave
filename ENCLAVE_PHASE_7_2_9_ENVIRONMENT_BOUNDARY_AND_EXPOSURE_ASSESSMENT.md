# ENCLAVE — Phase 7.2.9: Preview/Production Environment Boundary Enforcement & Exposure Assessment

**Role:** Principal Application Security Architect, Senior Distributed Systems Engineer, Vercel Infrastructure Security Engineer  
**Date:** December 4, 2026  
**Repository:** `https://github.com/harshit08v/enclave`  
**Production URL (Untouched):** `https://enclave.vercel.app` (`dpl_GvTYhfqpZW3YJGR6yhQheyLHWH1B`)  
**Previous Preview Assessed for Exposure:** `dpl_5bSP8kfaszF8nuSWoLYbJm4Xx91Z` (`https://enclave-f7z66qlrb-trakson.vercel.app`)  
**Phase 7.2.8 Clean Preview:** `dpl_B5nPN53xNT8WQWriaeWNMJSc4fuM` (`https://enclave-46gzy4cf5-trakson.vercel.app`)  
**Phase 7.2.9 Boundary-Enforced Preview:** `dpl_EhrNMLNJ4ywNyqpV26vqFeWjgTVo` (`https://enclave-pd2jhdh8f-trakson.vercel.app`)  
**Production Baseline Commit:** `2fd49f9c8e6a7412595c17878a955bf68ba13010`

---

```
========================================================================================
FINAL VERDICT:
CODE-LEVEL BOUNDARY IMPLEMENTED — EXTERNAL ISOLATION BLOCKED
========================================================================================
```

## 1. Executive Summary & Final Verdict

Phase 7.2.9 implemented a strict, centralized, fail-closed Preview/Production environment boundary across Redis, Firebase (server and client bundles), Brevo transactional email delivery, HMAC rate-limit peppers, and canonical URL resolution:

1. **Zero Production Fallback in Code:** Implemented [`src/lib/envConfig.ts`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/src/lib/envConfig.ts) using `VERCEL_ENV` / `NEXT_PUBLIC_VERCEL_ENV` (never assuming `NODE_ENV` separates Preview from Production). When `VERCEL_ENV === 'preview'`, all Redis, Firebase, email, pepper, and canonical URL resolvers **strictly refuse** shared `Production, Preview` credentials and hardcoded `enclave-1cd2f` / `enclave.vercel.app` fallbacks, failing closed when isolated `STAGING_*` variables are absent.
2. **Live Preview Fail-Closed Verification:** Deployed Preview build `dpl_EhrNMLNJ4ywNyqpV26vqFeWjgTVo` (`https://enclave-pd2jhdh8f-trakson.vercel.app`) without external staging backends and verified `POST /api/auth/login` immediately returns **`HTTP/1.1 503 Service Unavailable`** (`RATE_LIMIT_UNAVAILABLE`, `Retry-After: 30`) with zero connections to shared Production Redis (`one-oarfish...`) and zero secret leaks.
3. **Previous Deployment Exposure Assessment (`dpl_5bSP8kfaszF8nuSWoLYbJm4Xx91Z`):** Verified `.enclave-data/users.json` (`936` synthetic `@example.com` test records with Argon2id hashes/hashed verification tokens) and `.enclave-data/audit.json` (`1,000` test audit entries) return `HTTP 404 Not Found` externally (`/404`) and are not loaded in `NODE_ENV === 'production'`. However, because historical Nov 30–Dec 4 logs exceed Hobby log retention and the raw source archive remains stored in Vercel's team dashboard until deleted, we classify retention as unverified historical exposure and recommend deleting `dpl_5bSP8kfaszF8nuSWoLYbJm4Xx91Z` through an authorized action.
4. **External Isolation Still Blocked:** Separate Upstash Redis, Firebase staging project, and Brevo staging credentials could not be provisioned because external dashboard/API credentials are unavailable in this environment. Mutating staging smoke tests remain **halted** and Production remains **100% untouched**.

---

## 2. Files Changed & Exact Code-Level Changes

| File | Change Summary |
| :--- | :--- |
| [`src/lib/envConfig.ts`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/src/lib/envConfig.ts) *(new)* | Centralized environment resolver (`getEnclaveDeploymentEnv`, `resolveRedisConfig`, `tryResolveRedisConfig`, `resolveServerFirebaseProjectId`, `resolveClientFirebaseConfig`, `resolveAppBaseUrl`, `resolveEmailDeliveryConfig`). Enforces strict Preview/Production separation and zero fallback to shared Production values. |
| [`next.config.ts`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/next.config.ts#L3-L7) | Maps non-secret deployment context `NEXT_PUBLIC_VERCEL_ENV` and `NEXT_PUBLIC_VERCEL_URL` from `VERCEL_ENV` / `VERCEL_URL` so client bundles detect `'preview'` vs `'production'` accurately. |
| [`src/lib/rateLimitEngine.ts`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/src/lib/rateLimitEngine.ts#L20-L269) | Wired `createDefaultRedisTransport()` to resolve Redis endpoints exclusively through `resolveRedisConfig()`. |
| [`src/lib/serverAccountAdminAdapter.ts`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/src/lib/serverAccountAdminAdapter.ts#L476-L498) | Wired `DistributedAccountAdminStoreAdapter` and `getAccountAdminStoreAdapter()` to `resolveRedisConfig()` / `tryResolveRedisConfig()`. |
| [`src/lib/serverRoomAdapter.ts`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/src/lib/serverRoomAdapter.ts#L586-L595) | Wired `DistributedRoomStoreAdapter` and `getRoomStoreAdapter()` to `resolveRedisConfig()` / `tryResolveRedisConfig()`. |
| [`src/lib/serverAuth.ts`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/src/lib/serverAuth.ts#L10-L105) | Removed module-level hardcoded `'enclave-1cd2f'` fallback; `verifyFirebaseIdToken()` resolves project ID via `resolveServerFirebaseProjectId()` at call time. |
| [`src/lib/firebaseClient.ts`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/src/lib/firebaseClient.ts#L22-L176) | Removed all hardcoded Production `'AIzaSyB0...'` and `'enclave-1cd2f'` literals; switched to lazy `ensureFirebaseClientInitialized()` backed by `resolveClientFirebaseConfig()`. |
| [`src/lib/serverEmail.ts`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/src/lib/serverEmail.ts#L7-L95) | Replaced `getAppBaseUrl()`, `isBrevoConfigured()`, `getBrevoSender()`, and `sendBrevoEmail()` environment reads with `resolveAppBaseUrl()` and `resolveEmailDeliveryConfig()`. |
| [`src/lib/trustedClientIp.ts`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/src/lib/trustedClientIp.ts#L237-L253) | Restricted Preview pepper secret lookup in `getPepperRotationConfig()` strictly to `STAGING_RATE_LIMIT_PEPPER_ACTIVE_SECRET || RATE_LIMIT_PEPPER_ACTIVE_SECRET` (refusing `RATE_LIMIT_HMAC_SECRET`, `ENCLAVE_SECRET`, `NEXTAUTH_SECRET`). |
| [`src/app/api/auth/register/route.ts`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/src/app/api/auth/register/route.ts#L104-L110) | Passes validated `baseUrl` explicitly into `renderVerificationEmail()`. |
| [`src/app/api/auth/reset-password/route.ts`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/src/app/api/auth/reset-password/route.ts#L73-L79) | Passes validated `baseUrl` explicitly into `renderPasswordResetEmail()`. |
| [`src/app/api/auth/verify-email/route.ts`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/src/app/api/auth/verify-email/route.ts#L123-L129) | Passes validated `baseUrl` explicitly into `renderVerificationEmail()`. |
| [`tests/envBoundary.test.ts`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/tests/envBoundary.test.ts) *(new)* | Automated verification of all 11 environment-boundary, fail-closed, origin-rejection, and secret-redaction requirements. |
| [`tests/runAllTests.ts`](file:///c:/Users/harsh/OneDrive/Desktop/enclave/tests/runAllTests.ts#L30-L69) | Integrated `runEnvBoundaryTests()` into master test runner (`27` suites). |

---

## 3. Environment Variable Matrix (Names & Scopes Only)

| Variable Name | Vercel Scope | Used By Preview | Used By Production | Boundary Enforcement |
| :--- | :--- | :--- | :--- | :--- |
| `RATE_LIMIT_PEPPER_ACTIVE_ID` | `Preview` only | Yes | No | Isolated Preview config (`staging_v1`). |
| `RATE_LIMIT_PEPPER_ACTIVE_SECRET` | `Preview` only | Yes | No | Isolated 256-bit CSPRNG Preview secret. |
| `STAGING_ENCLAVE_REDIS_REST_URL` / `STAGING_UPSTASH_REDIS_REST_URL` | *(Not provisioned)* | **Required** | No | Preview fails closed (`HTTP 503`) while absent; rejects Prod match. |
| `STAGING_ENCLAVE_REDIS_REST_TOKEN` / `STAGING_UPSTASH_REDIS_REST_TOKEN` | *(Not provisioned)* | **Required** | No | Preview fails closed (`HTTP 503`) while absent. |
| `ENCLAVE_REDIS_REST_URL` / `UPSTASH_REDIS_REST_URL` | `Production, Preview` | **Ignored / Blocked** | Yes | Preview refuses to read; Production untouched. |
| `ENCLAVE_REDIS_REST_TOKEN` / `UPSTASH_REDIS_REST_TOKEN` | `Production, Preview` | **Ignored / Blocked** | Yes | Preview refuses to read; Production untouched. |
| `STAGING_FIREBASE_PROJECT_ID` / `NEXT_PUBLIC_STAGING_FIREBASE_*` | *(Not provisioned)* | **Required** | No | Preview fails closed; rejects `enclave-1cd2f`. |
| `FIREBASE_PROJECT_ID` / `NEXT_PUBLIC_FIREBASE_*` | `Production, Preview` | **Ignored / Blocked** | Yes | Preview refuses to read; Production untouched. |
| `STAGING_BREVO_API_KEY` / `STAGING_BREVO_SENDER_*` | *(Not provisioned)* | **Optional / Safe Fail** | No | Preview disables outbound email if absent or matching Prod key. |
| `BREVO_API_KEY` / `BREVO_SENDER_*` | `Production, Preview` | **Ignored / Blocked** | Yes | Preview refuses Production Brevo key. |
| `STAGING_APP_URL` / `VERCEL_URL` | Vercel runtime / optional | **Required** | Fallback | Preview ignores `APP_URL`/`NEXT_PUBLIC_APP_URL`; rejects Prod hostnames. |
| `APP_URL` / `APP_BASE_URL` / `NEXT_PUBLIC_APP_URL` | `Production, Preview` | **Ignored / Blocked** | Yes | Shared Production values (`enclave.vercel.app`) ignored in Preview. |

---

## 4. Redis, Firebase, Brevo & Canonical URL Isolation Evidence

- **Redis Boundary Verification:** Audited `rateLimitEngine.ts`, `serverAccountAdminAdapter.ts`, `serverRoomAdapter.ts`, `serverRoomStore.ts`, `serverAdminStore.ts`, `serverAuditStore.ts`, `serverSecurityStore.ts`, `serverSettingsStore.ts`, and `serverUserStore.ts`. All adapters route through `resolveRedisConfig()` / `tryResolveRedisConfig()`. Live probe `POST https://enclave-pd2jhdh8f-trakson.vercel.app/api/auth/login` confirmed **`HTTP/1.1 503 Service Unavailable`** (`{"error":"Authentication security service temporarily unavailable. Please try again shortly.","code":"RATE_LIMIT_UNAVAILABLE"}`), proving Preview refuses both shared `UPSTASH_REDIS_REST_URL` and `InMemory` fallback.
- **Firebase Boundary Verification:** `next.config.ts` injects `NEXT_PUBLIC_VERCEL_ENV` (`'preview'` on Preview builds). Both `resolveServerFirebaseProjectId()` (`serverAuth.ts`) and `resolveClientFirebaseConfig()` (`firebaseClient.ts`) reject missing `STAGING_*` configuration and explicitly throw if `projectId === 'enclave-1cd2f'`.
- **Brevo & Canonical URL Verification:** `resolveAppBaseUrl()` prioritizes `STAGING_APP_URL` -> `VERCEL_URL` -> `req` origin in Preview, strictly ignores `APP_URL`/`APP_BASE_URL`/`NEXT_PUBLIC_APP_URL`, and throws `[ENV_BOUNDARY_ERROR]` if any resolved hostname matches `enclave.vercel.app`, `enclave-rust.vercel.app`, or `enclave-trakson.vercel.app`. `resolveEmailDeliveryConfig()` refuses `BREVO_API_KEY` in Preview and disables outbound email unless an isolated `STAGING_BREVO_API_KEY` is provided.

---

## 5. Hardcoded Fallback Audit

Searched `src/` for all hardcoded Production literals:
- `git grep -n "enclave-1cd2f\|AIzaSy" src/` returned **0 matches** in tracked source files after updating `firebaseClient.ts` and `serverAuth.ts` (in `envConfig.ts`, `'enclave-1cd2f'` and `enclave.vercel.app` exist solely inside `PRODUCTION_FIREBASE_*` / `PRODUCTION_CANONICAL_HOSTNAMES` **blocklists** that reject Preview fallback, plus the `'production'` fallback in `resolveAppBaseUrl()`).
- `serverAccountAdminAdapter.ts` and `serverRoomAdapter.ts` refuse `InMemory` fallback whenever `VERCEL_ENV === 'preview'`, `VERCEL_ENV === 'production'`, or `NODE_ENV === 'production'`.

---

## 6. Previous Preview Deployment Exposure Assessment (`dpl_5bSP8kfaszF8nuSWoLYbJm4Xx91Z`)

| Assessment Item | Observed Evidence & Determination |
| :--- | :--- |
| **Bundle Inclusion** | Phase 7.2.7 `vercel deploy --dry` showed `.enclave-data\audit.json` (`332,932` bytes) and `.enclave-data\users.json` (`534,986` bytes) were uploaded into the 268-file source archive of `dpl_5bSP8kfaszF8nuSWoLYbJm4Xx91Z` (`Mon Nov 30 2026`). |
| **External HTTP Reachability** | `curl.exe -s -i https://enclave-f7z66qlrb-trakson.vercel.app/.enclave-data/users.json` and `/.enclave-data/audit.json` both returned **`HTTP/1.1 404 Not Found`** (`X-Matched-Path: /404`). Next.js serves static files solely from `public/`. |
| **Server Runtime Read Check** | `serverUserStore.ts` (line 126) and `serverAuditStore.ts` (line 85) invoke `loadPersistedUsers()` / `loadPersistedAuditLogs()` **only** when `NODE_ENV !== 'production'`. In Vercel runtime (`NODE_ENV === 'production'`), adapters connect only to Redis and never read `.enclave-data/*.json`. |
| **Contents Classification** | Local schema inspection confirmed `users.json` holds `936` synthetic `@example.com` test accounts (`100%` `example.com` domain) with Argon2id `passwordHash` and SHA-256 `verificationTokenHash` fields; `audit.json` holds `1,000` synthetic local test audit records. Zero production Firebase/Brevo/Redis API secrets are stored inside `.enclave-data/`. |
| **Access-Log & Archive Limitations** | `vercel logs dpl_5bSP8kfaszF8nuSWoLYbJm4Xx91Z` returned `18` entries (only Dec 4 audit requests). Historical access logs from Nov 30–Dec 4 are unavailable due to Vercel Hobby runtime log retention windows, and the raw uploaded source archive remains visible to authenticated `trakson` team members in Vercel Dashboard. **Historical exposure cannot be disproved by absence of older logs.** |
| **Recommended Action** | Restrict/delete `dpl_5bSP8kfaszF8nuSWoLYbJm4Xx91Z` via authorized Vercel operator action (`npx vercel rm enclave-f7z66qlrb-trakson.vercel.app --yes`). Note: Because `users.json` contains synthetic `@example.com` test records only, no real user credential rotation is indicated, though team source access should be audited. |

---

## 7. `.vercelignore`, `.gitignore` & Deployment Artifact Verification

- **`.vercelignore`:** Excludes `.enclave-data/`, `.env`, `.env.*` (`!.env.example`), `*.pem`, `ENCLAVE_*.md`, `tests/`, `scripts/`, `docs/`, `scratch/`, `coverage/`, `*.log`, `tsconfig.tsbuildinfo`, `.git`, `.next`, `.vercel`, `.DS_Store`.
- **`.gitignore` & Git Tracking:** `git ls-files .enclave-data` returned **0 tracked files**; `.gitignore` excludes `.enclave-data/` and `.env*`.
- **Deployment Payload (`npx vercel deploy --dry`):** Verified `185` files (`3,066,199` bytes), `97` excluded files under `"ignored"` including `.enclave-data\audit.json`, `.enclave-data\users.json`, `.env.local`, all `ENCLAVE_*.md`, `tests\*`, `scripts\*`, `docs\*`.
- **Client Static Bundle Scan (`scanBuildSecrets.ts` on `.next/static`, `61` files):** Zero Redis URLs/tokens, zero Brevo API keys, zero Admin credentials, and zero `.enclave-data` records appeared in `.next/static/`. (Two public-facing strings matched `.env.local` non-secret values: `NEXT_PUBLIC_FIREBASE_PROJECT_ID`=`enclave-1cd2f` from local `.env.local` during local build and public support email `enclave.support.legal@gmail.com` on footer/legal pages.)
- **Local Data Preserved:** `.enclave-data/audit.json` (`332,728` bytes) and `.enclave-data/users.json` (`536,921` bytes) preserved intact locally.

---

## 8. Test, Lint, Typecheck & Build Verification

### 8.1 Mocked / Isolated Unit & Security Suites (Zero Production Calls)
All suites executed cleanly after code changes (`exit code 0`):
- `tests/envBoundary.test.ts` (**13/13 checks PASSED**): Preview staging Redis selection, Preview fail-closed on missing Redis (`HTTP 503` + adapters), Preview rejection of Prod Redis URL equality, Production Redis resolution, Preview fail-closed on missing/copied Firebase (`enclave-1cd2f`), Preview isolated Firebase resolution, Production Firebase resolution, Preview canonical URL ignoring shared `APP_URL`, Preview rejection of `enclave.vercel.app`, Preview safe email disablement on missing/copied `BREVO_API_KEY`, and zero secret leaks in errors/responses.
- `tests/phase53Adversarial.test.ts` (**18/18 PASSED**)
- `tests/securityRemediationRegression.test.ts` (**PASSED**)
- `tests/accountAdminStore.test.ts` (**19/19 PASSED**)
- `tests/roomAdapter.test.ts` (**PASSED** — live Upstash check skipped since no `.env.local` Redis loaded in isolated `tsx` run)
- `tests/trustedClientIp.test.ts` (**PASSED**)
- `tests/firebaseAuth.test.ts` (**12/12 PASSED**)
- `tests/emailVerification.test.ts` (**10/10 PASSED**)
- `tests/passwordReset.test.ts` (**PASSED**)

### 8.2 Live Infrastructure Checks
- **Preview Fail-Closed Probe (`https://enclave-pd2jhdh8f-trakson.vercel.app/api/auth/login`):** `POST` returned **`HTTP/1.1 503 Service Unavailable`** (`RATE_LIMIT_UNAVAILABLE`), confirming runtime isolation on Vercel Preview.
- **Full Live Upstash Integration Suites (`authRateLimiter.test.ts` Part 7, `phase724Remediation.test.ts` Part 3):** **Intentionally NOT executed** in Phase 7.2.9 because `.env.local` points to Production Upstash Redis (`one-oarfish...`) and no isolated staging Redis DB exists yet.

### 8.3 Typecheck, Lint & Build (Post-Final-Edit)
- `npx tsc --noEmit`: **0 errors** (exit code `0`)
- `npm run lint` (`eslint src packages`): **0 errors**, 255 pre-existing warnings (exit code `0`)
- `npm run build`: **Compiled successfully in 9.3s**, TypeScript `8.2s`, `57/57` static & dynamic pages generated cleanly (exit code `0`).

---

## 9. Production Non-Interference Evidence

`npx vercel inspect https://enclave.vercel.app` confirmed Production remains untouched:
- **Deployment ID:** `dpl_GvTYhfqpZW3YJGR6yhQheyLHWH1B`
- **URL:** `https://enclave-5otdeyeil-trakson.vercel.app`
- **Created:** `Sun Nov 22 2026 20:41:50 GMT+0530`
- **Target:** `production`, **Status:** `● Ready`
- **Aliases:** `https://enclave.vercel.app`, `https://enclave-rust.vercel.app`, `https://enclave-trakson.vercel.app`.

---

## 10. External Operator Checklist & Status

| # | Operator Action Required | Status | Notes |
| :--- | :--- | :--- | :--- |
| 1 | Provision a separate Upstash Redis database for staging (`enclave-staging`) | **BLOCKED — EXTERNAL ACCESS REQUIRED** | Requires Upstash Console / API access. |
| 2 | Add Preview-only Vercel variables (`STAGING_UPSTASH_REDIS_REST_URL`, `STAGING_UPSTASH_REDIS_REST_TOKEN`, or `STAGING_ENCLAVE_REDIS_REST_*`) | **BLOCKED — EXTERNAL ACCESS REQUIRED** | Dependent on Step 1 credentials. |
| 3 | Provision a separate Firebase staging project, enable Email/Password + Google OAuth, and add Preview domain/alias to Authorized Domains | **BLOCKED — EXTERNAL ACCESS REQUIRED** | Requires Firebase Console access. Set `STAGING_FIREBASE_PROJECT_ID` and `NEXT_PUBLIC_STAGING_FIREBASE_*` on Preview. |
| 4 | Configure `STAGING_BREVO_API_KEY` + `STAGING_BREVO_SENDER_*` (sandbox/test-only) or keep `STAGING_EMAIL_MODE=disabled` in Preview | **BLOCKED — EXTERNAL ACCESS REQUIRED** | Email currently fails safely (`disabled`) in Preview without external creds. |
| 5 | Configure Preview canonical URL (`STAGING_APP_URL` or rely on automatic `VERCEL_URL` / dedicated staging alias) | **CONFIGURED BUT NOT VERIFIED** | Code boundary already ignores shared `APP_URL` and resolves `VERCEL_URL`; full email link verification awaits isolated staging email + Redis. |
| 6 | Verify Preview HMAC pepper configuration (`RATE_LIMIT_PEPPER_ACTIVE_ID` & `RATE_LIMIT_PEPPER_ACTIVE_SECRET` scoped strictly to `Preview`) | **CONFIGURED BUT NOT VERIFIED** | Present in Vercel `Preview` scope via `vercel env ls`; live `429` + rotation test awaits isolated staging Redis. |
| 7 | Verify no shared Production credentials are selected by Preview | **CONFIGURED BUT NOT VERIFIED** | Code enforcement verified by unit tests & live `503` probe; full end-to-end verification awaits staging backends. |
| 8 | Delete old bundle `dpl_5bSP8kfaszF8nuSWoLYbJm4Xx91Z` and redeploy Preview after setting staging env vars | **NOT STARTED** | Requires operator execution after Steps 1–4. |
| 9 | Verify live staging backend identities & run Phase 7.2.7 smoke tests without touching Production | **NOT STARTED** | Gated behind Steps 1–8. |

---

## 11. Exact Commit / Working-Tree / Deployment Identity

- **Git Branch & `HEAD`:** `main` @ `2fd49f9c8e6a7412595c17878a955bf68ba13010`
- **Working Tree:** `14` modified tracked files (`+260 / -177`), `1` untracked `.vercelignore`, `5` untracked implementation/test/script files, `12` untracked phase reports (`ENCLAVE_PHASE_*.md`). Uncommitted; not pushed.
- **Latest Preview Deployment:** `dpl_EhrNMLNJ4ywNyqpV26vqFeWjgTVo` (`https://enclave-pd2jhdh8f-trakson.vercel.app`, built prior to 1-line Production error-message prefix tweak in `envConfig.ts` line 141 for backward-compatible unit-test regexes).
- **Production Deployment:** `dpl_GvTYhfqpZW3YJGR6yhQheyLHWH1B` (`https://enclave-5otdeyeil-trakson.vercel.app` / `https://enclave.vercel.app`).

---

## 12. Residual Risks & Recommended Next Phase

- **Residual Risk 1 (External Infrastructure Absence):** Preview cannot run stateful authentication, registration, or rate-limit tests until isolated staging Upstash Redis and Firebase staging projects are provisioned externally.
- **Residual Risk 2 (Old Artifact Retention):** `dpl_5bSP8kfaszF8nuSWoLYbJm4Xx91Z` remains in Vercel team deployment history until deleted by an authorized operator.
- **Residual Risk 3 (Production Pepper Env Vars Before Production Release):** Production does not yet have `RATE_LIMIT_PEPPER_ACTIVE_ID` / `RATE_LIMIT_PEPPER_ACTIVE_SECRET` configured in Vercel `Production` environment variables; these must be added strictly to `Production` before any future Phase 7 Production promotion.
- **Recommended Next Phase:** **Phase 7.2.10 — Provision External Staging Backends & Execute Isolated Staging Verification** (provision Upstash staging DB + Firebase staging project -> populate Preview-only `STAGING_*` vars -> delete `dpl_5bSP8kfaszF8nuSWoLYbJm4Xx91Z` -> redeploy Preview -> run full Phase 7.2.7 smoke & pepper-rotation battery).

---

```
========================================================================================
FINAL VERDICT:
CODE-LEVEL BOUNDARY IMPLEMENTED — EXTERNAL ISOLATION BLOCKED
========================================================================================
```
