# ENCLAVE — Source Export Manifest (`ENCLAVE_PHASE_7_2_9_SOURCE_REVIEW.zip`)

**Export Date:** December 4, 2026  
**Role:** Senior Repository Engineer & Security-Conscious Release Engineer  
**Archive Path:** `c:\Users\harsh\OneDrive\Desktop\enclave\ENCLAVE_PHASE_7_2_9_SOURCE_REVIEW.zip`  
**Mode:** STRICTLY READ-ONLY SOURCE EXPORT

---

## 1. Repository & Working-Tree Identity

| Field | Value |
| :--- | :--- |
| **Git Branch** | `main` |
| **Current `HEAD` Commit** | `2fd49f9c8e6a7412595c17878a955bf68ba13010` (`fix(security): phase 6.1 link secret enforcement and first-contact identity verification`) |
| **Production Baseline Commit** | `2fd49f9c8e6a7412595c17878a955bf68ba13010` |
| **Working-Tree Modifications Included** | **Yes** — Includes all `14` modified tracked files (`+260 / -177` lines) and all untracked Phase 7.2.1–7.2.9 implementation, configuration, and test files (`src/lib/envConfig.ts`, `src/lib/rateLimitEngine.ts`, `src/lib/trustedClientIp.ts`, `src/lib/authRateLimiter.ts`, `tests/envBoundary.test.ts`, `.vercelignore`, etc.). |

---

## 2. ZIP Archive Summary & Verification

| Metric | Verified Result |
| :--- | :--- |
| **Archive Filename** | `ENCLAVE_PHASE_7_2_9_SOURCE_REVIEW.zip` |
| **ZIP Size** | `1,959,854` bytes (~`1.87` MiB) |
| **Included File Count** | `271` files |
| **Archive Path Normalization** | Clean POSIX relative paths (`src/lib/envConfig.ts`); `0` absolute paths, `0` backslashes, `0` duplicates |
| **Forbidden / Sensitive Path Check** | `0` forbidden paths (`.env*` excluding `.env.example`, `.enclave-data/`, `users.json`, `audit.json`, `node_modules/`, `.next/`, `.git/`, `.vercel/`, `tsconfig.tsbuildinfo` all confirmed absent) |
| **Required File Completeness** | `31 / 31` core Phase 7.2.1–7.2.9 implementation, auth route, test, and config files verified present |

### 2.1 Top-Level Breakdown of Included Files (`271` Total)

| Directory / File Group | File Count | Disk Count Match | Notes |
| :--- | :--- | :--- | :--- |
| `src/` | `142` | `142 / 142` | Complete Next.js App Router pages, API routes, and libraries (including `envConfig.ts`, `rateLimitEngine.ts`, `trustedClientIp.ts`, `authRateLimiter.ts`, `firebaseClient.ts`, `serverAuth.ts`, `serverEmail.ts`, adapters). |
| `tests/` | `39` | `39 / 39` | All automated unit, security, adversarial, and boundary test suites (`envBoundary.test.ts`, `authRateLimiter.test.ts`, `rateLimitEngine.test.ts`, `trustedClientIp.test.ts`, `phase724Remediation.test.ts`, `runAllTests.ts`, `prototype/`). |
| `public/` | `17` | `17 / 17` | Static assets, icons, `llms.txt`, Google site verification HTML. |
| `docs/` | `8` | `8 / 8` | Architecture, threat model, protocol, key lifecycle, and incident response documentation. |
| `scripts/` | `8` | `8 / 8` | Source utility, smoke test, and screenshot scripts (no credentials embedded). |
| `packages/` | `6` | `6 / 6` | `packages/crypto/` and `packages/protocol/`. |
| `components/` | `2` | `2 / 2` | `components/ui/button.tsx`, `components/ui/hero-1.tsx`. |
| Root Configs & Manifests | `14` | `14 / 14` | `package.json`, `package-lock.json`, `tsconfig.json`, `next.config.ts`, `postcss.config.mjs`, `eslint.config.mjs`, `next-env.d.ts`, `vercel.json`, `.gitignore`, `.vercelignore`, `.env.example`, `README.md`, `AGENTS.md`, `CLAUDE.md`. |
| Root `ENCLAVE_*.md` Reports | `35` | `35 / 35` | Historical security, UI, architecture, and Phase 7.1–7.2.9 audit reports for reviewer context. |

---

## 3. Excluded Paths & Reasons

All excluded paths remain **unmodified and preserved** on local disk; exclusion applied strictly to the ZIP archive:

| Excluded Path / Pattern | Exclusion Reason |
| :--- | :--- |
| `.env.local` | Contains real local/shared environment credentials (Upstash Redis REST URL/token, Brevo API key, Admin credentials, Vercel OIDC token). |
| `.env`, `.env.*` (except `.env.example`) | Environment credential exclusion policy. |
| `.enclave-data/` (`users.json`, `audit.json`) | Contains `936` synthetic user records (with Argon2id hashes/hashed tokens) and `1,000` local audit log records. Preserved untouched on disk. |
| `node_modules/` | Installed third-party dependency packages (reproducible via `package-lock.json`). |
| `.next/` | Local Next.js build output and compiled artifacts. |
| `.git/` | Local Git repository history and metadata. |
| `.vercel/` | Local Vercel project linking metadata (`project.json`). |
| `tsconfig.tsbuildinfo` | Incremental TypeScript build cache artifact (`196,903` bytes). |
| `ENCLAVE_PHASE_7_2_9_SOURCE_REVIEW.zip` | Self-exclusion of output archive. |

---

## 4. Configuration & Secret Safety Review

- **`.env.example`:** Inspected directly; contains template placeholder strings only (e.g., `xkeysib-your-brevo-api-key-here`, `your-firebase-web-api-key`, commented `# FIREBASE_PRIVATE_KEY` example) and zero real credentials.
- **Test Fixtures (`tests/`):** Secret/URL scan confirmed all Redis endpoints in tests are mock placeholders (`https://mock-redis.upstash.io`, `https://mock.upstash.io`, `https://invalid-dead-redis-endpoint.upstash.io`) or `example.com` / `enclave.local` synthetic test fixtures; zero real user PII or credentials present.
- **Source Files (`src/`, `packages/`):** Zero hardcoded API keys or tokens; `src/lib/envConfig.ts` references `'enclave-1cd2f'` and `enclave.vercel.app` strictly as blocklist/production-boundary guards rather than credentials.
- **Root Markdown Reports (`ENCLAVE_*.md`):** Verified zero full credentials; Phase 7.2.7–7.2.9 reports reference only truncated prefixes (`one-oarfish...`, `AIzaSyB0...`) in security audit narratives.

---

## 5. Dependency Manifest Snapshot (`package.json` / `package-lock.json`)

- **Runtime Dependencies:** `next@16.3.8`, `react@19.2.8`, `react-dom@19.2.8`, `firebase@^13.0.0` (`13.0.0`), `firebase-admin@^14.5.0` (`14.5.0`), `hash-wasm@^4.12.0` (`4.12.0`), `@radix-ui/react-slot@^1.4.0` (`1.4.0`), `canvas-confetti@^1.9.4` (`1.9.4`), `class-variance-authority@^0.7.1` (`0.7.1`), `clsx@^2.1.1` (`2.1.1`), `lucide-react@^1.16.0` (`1.51.0`), `tailwind-merge@^3.7.0` (`3.7.0`), `three@^0.170.0` (`0.170.0`).
- **Dev Dependencies:** `typescript@^5.8.2` (`5.8.2`), `eslint@^9` (`9.39.5`), `eslint-config-next@16.3.8` (`16.3.8`), `tailwindcss@^4` (`4.3.3`), `@tailwindcss/postcss@^4` (`4.3.3`), `@types/node@^20` (`20.19.43`), `@types/react@^19` (`19.3.0`), `@types/react-dom@^19` (`19.3.0`), `@types/three@^0.170.0` (`0.170.0`), `@types/canvas-confetti@^1.9.0` (`1.9.0`), `puppeteer-core@^25.15.0` (`25.15.0`).

---

## 6. Before / After Git Integrity Verification

- **`git status --short` Comparison:** Identical across all tracked (`14` modified files) and untracked source/test/config files before and after export, with only the requested output artifacts (`ENCLAVE_PHASE_7_2_9_SOURCE_REVIEW.zip`, `ENCLAVE_SOURCE_EXPORT_MANIFEST.md`) added in the workspace root.
- **`git diff --stat` Comparison:** Identical before and after (`14 files changed, 260 insertions(+), 177 deletions(+)`).
- **Side Effects:** Zero source edits, zero deletions, zero Git commits/pushes, zero deployments, and zero external infrastructure calls.

---

## 7. Packaging Limitations & Notes

1. Because the Phase 7.2.1–7.2.9 codebase exists as uncommitted local working-tree modifications atop `HEAD` (`2fd49f9c8e6a7412595c17878a955bf68ba13010`), `.git/` was excluded per security requirements; reviewers inspecting commit history separately should compare this ZIP against baseline `2fd49f9c8e6a7412595c17878a955bf68ba13010`.
2. `ENCLAVE_SOURCE_EXPORT_MANIFEST.md` was written after the ZIP was created and is therefore delivered alongside the ZIP rather than inside it.
