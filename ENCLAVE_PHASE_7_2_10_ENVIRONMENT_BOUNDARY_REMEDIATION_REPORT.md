# ENCLAVE — Phase 7.2.10 Environment Boundary Remediation Report

**Scope:** Source-level remediation of defects identified in the supplied Phase 7.2.9 source export.  
**Execution mode:** Offline source editing and local verification only.  
**Deployment / infrastructure:** No deployment, Vercel setting changes, Redis calls, Firebase calls, Brevo calls, database operations, migrations, or secret rotations were performed.

## 1. Summary

The supplied source was modified to close the four critical environment-boundary defects and two related origin/credential edge cases. Existing Production environment variable names and normal resolution paths were retained. Preview now requires staging-specific credentials and explicit controls; unknown deployment state no longer silently becomes local development.

**Status: Source remediation implemented; full project verification and live staging isolation remain pending. This report does not authorize deployment.**

## 2. Files changed

1. `src/lib/envConfig.ts`
2. `src/lib/trustedClientIp.ts`
3. `src/lib/serverEmail.ts`
4. `src/lib/serverRoomAdapter.ts`
5. `src/lib/serverAccountAdminAdapter.ts`
6. `tests/envBoundary.test.ts`
7. `.env.example`
8. `ENCLAVE_PHASE_7_2_10_ENVIRONMENT_BOUNDARY_REMEDIATION_REPORT.md`

No package manifest or lockfile was changed. No API route contract, database schema, migration, cryptographic protocol, room lifecycle, or UI file was changed.

## 3. Remediation details

### 3.1 Redis explicit-credential bypass

- `resolveRedisConfig()` now validates every explicit URL/token pair against the active deployment environment.
- Preview accepts explicit credentials only when both URL and token exactly match the configured staging Redis pair.
- Production accepts explicit credentials only when both match the configured Production Redis pair.
- Partial explicit pairs are rejected.
- Preview rejects a staging endpoint matching either Production endpoint alias, and rejects a staging token matching either Production token alias.
- Both distributed room and account/admin adapter constructors now route explicit credentials through the central resolver rather than storing them directly.
- `tryResolveRedisConfig()` rejects unknown deployment state instead of allowing adapter selection to fall through to local in-memory behavior.

### 3.2 Preview Brevo recipient allowlist

- Preview email delivery is disabled unless `STAGING_EMAIL_MODE=enabled` is explicitly set.
- A distinct `STAGING_BREVO_API_KEY` is required.
- A non-empty `STAGING_EMAIL_RECIPIENT_ALLOWLIST` containing valid email addresses is required.
- The allowlist is normalized and deduplicated.
- `sendBrevoEmail()` checks every `to` recipient against the allowlist immediately before dispatch. Any unapproved recipient causes a local rejection; no HTTP request is made.
- Unknown deployment state disables email delivery.

### 3.3 HMAC pepper separation

- Preview now reads only `STAGING_RATE_LIMIT_PEPPER_ACTIVE_ID` and `STAGING_RATE_LIMIT_PEPPER_ACTIVE_SECRET` for its active key.
- Preview previous-key continuity reads only `STAGING_RATE_LIMIT_PEPPER_PREVIOUS_ID` and `STAGING_RATE_LIMIT_PEPPER_PREVIOUS_SECRET`.
- Generic Production pepper variables are no longer Preview fallbacks.
- Previous ID and secret must be configured together.
- Unknown deployment state rejects pepper resolution.
- Explicit pepper injection is restricted to local development/test; Preview and Production cannot override environment-bound pepper selection through the helper's custom configuration parameter.
- Production's existing generic pepper resolution order remains unchanged.

### 3.4 Unknown deployment handling

- `EnclaveDeploymentEnv` now includes `unknown`.
- Known Vercel values are resolved explicitly. An invalid deployment marker returns `unknown`.
- A production runtime with no deployment marker returns `unknown`, not `local`.
- A `development` marker combined with `NODE_ENV=production` is treated as `unknown`.
- Redis, Firebase server configuration, canonical URL resolution, and HMAC pepper resolution reject unknown state. Email remains disabled in unknown state.
- Client Firebase resolution rejects missing or invalid deployment markers in production builds.

### 3.5 Preview canonical URL hardening

- Preview no longer accepts the inbound request URL/Host as a fallback canonical origin.
- Preview canonical origin must come from explicit staging URL configuration or Vercel's deployment-provided `VERCEL_URL`.

## 4. Regression coverage added

`tests/envBoundary.test.ts` now includes coverage for:

- Preview explicit Production Redis credentials rejected.
- Explicit staging Redis credentials accepted.
- Rate-limit transport and both distributed adapter constructors reject explicit Production Redis credentials in Preview.
- Preview generic Production pepper fallback rejected.
- Preview staging pepper selected while generic Production previous pepper is ignored; custom pepper injection rejected in Preview.
- Preview email configuration requires explicit enablement and recipient allowlist.
- Preview dispatch to a non-allowlisted address rejected before network dispatch.
- Preview email disabled without an allowlist.
- Untrusted Preview request-origin fallback rejected.
- Unknown production deployment marker rejected across Redis, Firebase, canonical URL, and pepper resolution; email disabled.

The tests use sentinel credentials and mocked/local code paths. No real service credentials were used.

## 5. Verification performed

| Verification | Result | Notes |
|---|---|---|
| TypeScript transpile/syntax check of all six changed TypeScript files | PASS | No syntax diagnostics |
| Strict targeted TypeScript check: `envConfig.ts`, `trustedClientIp.ts`, `serverEmail.ts` | PASS | Used temporary ambient declarations only because the dependency install was incomplete |
| Targeted runtime smoke tests | PASS — 14 assertions | Exercised Redis explicit credential rejection, staging credential acceptance, pepper separation, email recipient rejection, untrusted URL rejection, and unknown environment rejection |
| Full `npm ci` dependency installation | BLOCKED | Installation timed out; package tree remained incomplete. Node 22 also emitted engine warnings for Firebase packages requiring Node >=24.12.0 |
| Full repository `tsc --noEmit` | BLOCKED | Could not run to completion because dependency/type packages were incomplete after the install timeout |
| Full test suite | NOT RUN | `tsx` and complete dependency tree were not available |
| ESLint | NOT RUN | Dependency installation incomplete |
| Next.js production build | NOT RUN | Dependency installation incomplete |
| Live Preview Redis/Firebase/Brevo verification | NOT RUN | Intentionally not attempted; the uploaded source contained no isolated infrastructure credentials and no live side effects were authorized |

## 6. Important deployment configuration required

Before any Preview deployment can be considered operational, configure these in the Vercel **Preview** scope only:

- `STAGING_ENCLAVE_REDIS_REST_URL` and `STAGING_ENCLAVE_REDIS_REST_TOKEN` (or the staging Upstash aliases)
- Staging Firebase project and `NEXT_PUBLIC_STAGING_FIREBASE_*` public configuration
- `STAGING_RATE_LIMIT_PEPPER_ACTIVE_ID` and `STAGING_RATE_LIMIT_PEPPER_ACTIVE_SECRET`
- Optional staging previous pepper pair, only during a deliberate rotation window
- `STAGING_APP_URL` if not relying on Vercel's Preview `VERCEL_URL`
- `STAGING_BREVO_API_KEY`, `STAGING_EMAIL_MODE=enabled`, and a tightly controlled `STAGING_EMAIL_RECIPIENT_ALLOWLIST` only if test email dispatch is genuinely needed

Keep `STAGING_EMAIL_MODE=disabled` unless there is a specific test requirement. The code allowlist is an additional safety boundary, not a substitute for an isolated Brevo account/key and test-only recipients.

## 7. Remaining blockers and limitations

1. Full project tests, lint, and production build have not passed; they have not yet been run successfully.
2. Preview infrastructure is still not proven isolated. Code-level rejection does not create a separate Upstash database or Firebase project.
3. This source export did not include `.git`; exact Git HEAD, branch, and working-tree correspondence cannot be independently verified.
4. Vercel Preview environment variables and the actual deployed build were not inspected.
5. The CSP still contains broad Firebase host allowances. These are not used as the primary project-selection boundary, but a separate CSP tightening review may be warranted after staging Firebase is available.

## 8. Release decision

**DO NOT DEPLOY THIS ZIP TO PRODUCTION.**

Next gate: run the complete dependency install under the repository's supported Node version, full typecheck, full test suite, lint, and production build; then perform controlled Preview verification against genuinely isolated staging services. A separate read-only review should inspect the resulting commit and deployment configuration before any release authorization.
