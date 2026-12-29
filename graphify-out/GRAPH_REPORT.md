# Graph Report - OnlineClipboard  (2026-12-30)

## Corpus Check
- 76 files · ~24,586 words
- Verdict: corpus is large enough that graph structure adds value.

## Summary
- 593 nodes · 1022 edges · 31 communities (24 shown, 7 thin omitted)
- Extraction: 100% EXTRACTED · 0% INFERRED · 0% AMBIGUOUS · INFERRED: 3 edges (avg confidence: 0.7)
- Token cost: 0 input · 0 output

## Graph Freshness
- Built from commit: `7970285a`
- Run `git rev-parse HEAD` and compare to check if the graph is stale.
- Run `graphify update .` after code changes (no API cost).

## Community Hubs (Navigation)
- auth.ts
- Send.tsx
- drive.ts
- shares.ts
- scripts
- devDependencies
- devDependencies
- compilerOptions
- compilerOptions
- App.tsx
- package.json
- compilerOptions
- Online Clipboard — Architecture & Spec
- fileShares.test.ts
- FakeRedis
- receiveFile.test.ts
- tsconfig.build.json
- cleanup.test.ts
- drive.test.ts
- Online Clipboard — project guide for Claude
- fakeRedis.ts
- auth.test.ts
- history.test.ts
- .prettierrc.json
- express-session.d.ts
- tsconfig.json
- health.test.ts

## God Nodes (most connected - your core abstractions)
1. `FakeRedis` - 20 edges
2. `compilerOptions` - 18 edges
3. `scripts` - 17 edges
4. `compilerOptions` - 16 edges
5. `AppError` - 14 edges
6. `Env` - 13 edges
7. `compilerOptions` - 13 edges
8. `googleErrorStatus()` - 12 edges
9. `Online Clipboard — Architecture & Spec` - 12 edges
10. `describeGoogleError()` - 11 edges

## Surprising Connections (you probably didn't know these)
- `signedInAgent()` --calls--> `signIn()`  [EXTRACTED]
  server/test/drive.test.ts → server/test/helpers/signIn.ts
- `signedInAgent()` --calls--> `signIn()`  [EXTRACTED]
  server/test/history.test.ts → server/test/helpers/signIn.ts
- `createApp()` --indirect_call--> `errorHandler()`  [INFERRED]
  server/src/app.ts → server/src/middleware/error.ts
- `createApp()` --indirect_call--> `notFound()`  [INFERRED]
  server/src/app.ts → server/src/middleware/error.ts
- `errorSummary()` --calls--> `describeGoogleError()`  [EXTRACTED]
  server/src/services/cleanup.ts → server/src/lib/google.ts

## Import Cycles
- None detected.

## Communities (31 total, 7 thin omitted)

### Community 0 - "auth.ts"
Cohesion: 0.06
Nodes (52): RFC-5987, AppOptions, createApp(), Env, envSchema, here, app, server (+44 more)

### Community 1 - "Send.tsx"
Cohesion: 0.06
Nodes (52): CopyButton(), AFTER_EXPIRY, PinCard(), formatDuration(), secondsUntil(), useCountdown(), ApiError, ApiErrorBody (+44 more)

### Community 2 - "drive.ts"
Cohesion: 0.09
Nodes (49): createOAuthClient(), describeGoogleError(), DriveClient, driveFor(), GoogleErrorBody, googleErrorReason(), googleErrorStatus(), isDriveApiDisabled() (+41 more)

### Community 3 - "shares.ts"
Cohesion: 0.07
Nodes (50): sharesRouter, isGoogleNativeType(), generatePin(), lookupPin(), normalizePin(), PIN_PATTERN, pinKey(), pinSecondsLeft() (+42 more)

### Community 4 - "scripts"
Cohesion: 0.05
Nodes (43): connect-redis, dotenv, express, express-session, googleapis, ioredis, node-cron, @prisma/client (+35 more)

### Community 5 - "devDependencies"
Cohesion: 0.06
Nodes (35): concurrently, dotenv-cli, prisma, devDependencies, concurrently, dotenv-cli, eslint, eslint-config-prettier (+27 more)

### Community 6 - "devDependencies"
Cohesion: 0.07
Nodes (29): eslint-plugin-react-hooks, eslint-plugin-react-refresh, @types/react, @types/react-dom, vite, @vitejs/plugin-react, devDependencies, eslint (+21 more)

### Community 7 - "compilerOptions"
Cohesion: 0.08
Nodes (24): DOM, DOM.Iterable, vite/client, compilerOptions, allowImportingTsExtensions, isolatedModules, jsx, lib (+16 more)

### Community 8 - "compilerOptions"
Cohesion: 0.09
Nodes (22): test, vitest.config.ts, compilerOptions, esModuleInterop, forceConsistentCasingInFileNames, isolatedModules, lib, module (+14 more)

### Community 9 - "App.tsx"
Cohesion: 0.17
Nodes (12): AuthContext, AuthContextValue, AuthStatus, DriveStatus, User, AuthProvider(), useAuth(), Layout() (+4 more)

### Community 10 - "package.json"
Cohesion: 0.10
Nodes (20): react, react-dom, react-router, dependencies, react, react-dom, react-router, description (+12 more)

### Community 11 - "compilerOptions"
Cohesion: 0.11
Nodes (18): ES2023, eslint.config.js, vite.config.ts, compilerOptions, allowImportingTsExtensions, isolatedModules, lib, module (+10 more)

### Community 12 - "Online Clipboard — Architecture & Spec"
Cohesion: 0.12
Nodes (16): 10. Edge cases, 11. Environment variables, 1. What it does, 2. Components, 3. Google OAuth, 4. Data model (Prisma / PostgreSQL), 5. Redis keys, 6. API (+8 more)

### Community 13 - "fileShares.test.ts"
Cohesion: 0.23
Nodes (7): body, m, signedInAgent(), signIn(), m, signedInAgent(), validBody

### Community 16 - "tsconfig.build.json"
Cohesion: 0.25
Nodes (7): ./tsconfig.json, compilerOptions, outDir, rootDir, extends, include, src

### Community 18 - "drive.test.ts"
Cohesion: 0.25
Nodes (3): m, signedInAgent(), UserRow

### Community 19 - "Online Clipboard — project guide for Claude"
Cohesion: 0.29
Nodes (6): Commands (fill in as they are created), Conventions, Online Clipboard — project guide for Claude, Repo layout, Rules that must never be broken, Stack

### Community 21 - "auth.test.ts"
Cohesion: 0.33
Nodes (3): { upsert, findUnique, verifySignInCode }, USER, USER_ROW

### Community 22 - "history.test.ts"
Cohesion: 0.40
Nodes (4): ID(), m, row(), signedInAgent()

### Community 23 - ".prettierrc.json"
Cohesion: 0.40
Nodes (4): printWidth, semi, singleQuote, trailingComma

## Knowledge Gaps
- **230 isolated node(s):** `singleQuote`, `semi`, `trailingComma`, `printWidth`, `name` (+225 more)
  These have ≤1 connection - possible missing edges or undocumented components.
- **7 thin communities (<3 nodes) omitted from report** — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `devDependencies` connect `devDependencies` to `scripts`?**
  _High betweenness centrality (0.012) - this node is a cross-community bridge._
- **What connects `singleQuote`, `semi`, `trailingComma` to the rest of the system?**
  _230 weakly-connected nodes found - possible documentation gaps or missing edges._
- **Should `auth.ts` be split into smaller, more focused modules?**
  _Cohesion score 0.05727605727605728 - nodes in this community are weakly interconnected._
- **Should `Send.tsx` be split into smaller, more focused modules?**
  _Cohesion score 0.060528559249786874 - nodes in this community are weakly interconnected._
- **Should `drive.ts` be split into smaller, more focused modules?**
  _Cohesion score 0.09147869674185463 - nodes in this community are weakly interconnected._
- **Should `shares.ts` be split into smaller, more focused modules?**
  _Cohesion score 0.0726764500349406 - nodes in this community are weakly interconnected._
- **Should `scripts` be split into smaller, more focused modules?**
  _Cohesion score 0.045454545454545456 - nodes in this community are weakly interconnected._