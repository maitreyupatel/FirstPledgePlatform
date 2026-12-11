# TODOS

## Owner actions (2026-12-11, only the owner can do these)

### Rotate and revoke
**Priority:** P1
- Revoke the leaked `GEMINI_API_KEY` (secret-scanning alert #3) and `GOOGLE_API_KEY` + its CSE (alert #4), then close alerts #2-#4 on GitHub.
- Rotate `CRON_SECRET` (an earlier value is in public git history), then update Vercel.
- Confirm the old Groq key is deleted and the old Supabase project `ilsw...` is gone.

### Switch Supabase to the new API keys (deadline 2026-12-31)
**Priority:** P1
Set `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY` and `VITE_SUPABASE_PUBLISHABLE_KEY` in Vercel and `.env` (sb_publishable_ / sb_secret_), redeploy, then disable the legacy keys after a few stable days. No code change needed.

### Vercel and Supabase settings
**Priority:** P2
- Make sure the production `ADMIN_API_KEY` is at least 32 characters (otherwise API-key admin access is off), and sign in once as the admin user.
- Remove `COMPOUND_RESEARCH` and `GROQ_COMPOUND_MODEL` from Vercel (dead).
- Turn off Supabase sign-ups (the sign-up UI is gone; the endpoint is still open).
- Optional: a `HEALTHCHECKS_PING_URL` repository secret for a dead-man's switch on the health watch.
- Decide the ODbL share-alike posture for the catalog derived from Open Food Facts / Open Beauty Facts.

## Supabase Console (user action required)

### Enable leaked-password protection
**Priority:** P1
Security advisor flag: Supabase Auth can check passwords against HaveIBeenPwned.
Console-only toggle (Auth → Settings). Cannot be done via SQL/API.

## Monitoring (user action recommended)

### Second channel for /api/health (optional)
**Priority:** P3
Done: `.github/workflows/health-watch.yml` (daily; reads `/api/health` `status`,
`reasons[]` and `warnings[]`, and opens, updates and closes one `health-watch`
issue; fails on an unreachable or unreadable endpoint, an empty or 72h-stale
catalog, no scheduled run recorded, or a last scheduled run >24.5h old; warns
on a failed or killed last run). Keepalive jobs defeat GitHub's 60-day
auto-disable. Optional: an external keyword monitor (e.g. UptimeRobot on
`"status":"degraded"`) at https://maitreyupatel-first-pledgeplatform.vercel.app/api/health
as a second channel.

## Catalog

### Research Yoga Bar Muesli+ real ingredient label
**Priority:** P2
Unpublished pending research — the OFF record had a truncated 3-item list.
Find the real label (yogabars.in / pack photo), re-vet, publish.

### Review remaining drafts
**Priority:** P2
45 drafts (2026-09-26); triage is tracked in IMPROVEMENT_BACKLOG E3.6/E1.13,
using `POST /api/admin/products/:id/reingest`.

### rom&nd Glasting Melting Balm convergence
**Priority:** P3
16/30 ingredients cached; the daily cron will finish and auto-publish/draft it
within ~5 runs. No action needed unless it stalls.

## AI Pipeline

### Evidence layer to replace Compound and Google CSE (PR-B)
**Priority:** P1 (Google's Custom Search JSON API ends 2027-01-01)
Groq Compound has been dead since 2026-09-21 and CSE is optional and sticky-off,
so unknown ingredients get model recall only. Add a free evidence layer
(PubChem / Wikipedia, cached per ingredient, cited by registry URL) and
update the trust copy if grounding changes. Spec: ai_design.md and
groq_research.md in the local `.backups/design-2026-12-04/`.

### INS validator and verdict lock (A2, A3)
**Priority:** P2
Validate INS codes quoted in rationales against the registry, and lock a
registry-backed verdict so a model answer cannot flip it. Then data-repair
steps 6-7 and the draft re-ingests.

### Open Food Facts account and queue fill (ingest phases 2-3)
**Priority:** P3
Discovery is anonymous and paced; an OFF account lifts the anonymous throttle,
and a queue-fill job would feed `product_queue` ahead of the daily run.

### Review follow-ups for ingest and the AI pipeline (all low)
**Priority:** P3
From the independent review of PRs #25 and #26:
- Overlapping runs (a manual trigger during the scheduled one) can analyze and create the same discovered product: re-check existence right before the write.
- A queue row killed on its last allowed claim stays `processing` (nothing closes it once it is past the attempt cap).
- A `done` row blocks re-parking the same barcode (23505 on enqueue is read as "already queued").
- A body-read failure or timeout from Open Food Facts is classified `not_json` (never retried, recorded as 200); make it a retryable network error without changing non-2xx handling.
- The weekly refresh `fetchLimit` (11) is above what the paced loop reaches (about 7), so every full run ends `stoppedBy: deadline` with outcome ok: size the fetch to the pace or record the shortfall.
- `/api/admin/cron-status` shows an unreadable `ingest_runs` as an empty `discovery_7d`: mark it `unavailable`.
- One sustained-429 Groq call can run 175-215 s (the SDK retry sits inside `withRateLimitRetry`): give the wrapper a wall-clock budget that includes time inside the call.
- `IngredientAnalysisService` ignores its constructor argument and reads `INGEST_REUSE_DAYS` itself, while `aiVettingService` still passes `INGREDIENT_REFRESH_DAYS`: drop the argument, `opts.force` and the `done`/`total` parsing seam now that both branches have landed.

### Dependency alerts
**Priority:** P2
Dependabot: `zod` (runtime, major upgrade to 4.6.6 or later) and dev-scope
`vite`, `vitest`, `esbuild`, `postcss-selector-parser`. Upgrade with the test
suite as the gate.

### Evaluate BATCH_ANALYSIS in the cron
**Priority:** P2
Opt-in batching (one model call for 4-12 uncached ingredients) is implemented and
tested but default-off. Enable in a staging run, compare verdict quality vs
sequential, then consider making it the cron default.

## Design

### Full visual design review
**Priority:** P2
Run /design-review against localhost (needs browse daemon) — catalog, product
detail, and admin flows. Deferred from the 2026-07-24 improvement sweep.

### OFF image quality
**Priority:** P3
Some crowdsourced product photos are poor (e.g. an expiry-date close-up on
Heritage buttermilk). Consider an image-quality gate or manual image overrides
for showcase products.

## Completed

- **2026-12-11 — Remediation after the 2026-12-04 health check** (PRs #21, #24,
  #25, #26): security hardening (per-route body parsing after auth, rate
  limit, Node 24 CI with build and audit, 32-char admin key, no sign-up UI,
  remote-write guard, new Supabase key names); honest trust copy, ODbL
  attribution, methodology page and a `/api/health` contract with `status`,
  `reasons`, `warnings`; issue-based health watch with keepalive; AI pipeline
  that fails fast, never caches a failure and no longer depends on Compound;
  ingest with paced, recorded discovery, a resume queue and cache windows. 129
  guarded data-repair edits applied and two unsafe products unpublished.

- **2026-07-31 — Deadline-aware analyzeIngredients** (PR #4): cron passes its
  remaining budget; analysis aborts cleanly with cache retained; products
  converge across daily runs. Live-verified (Tata Salt, Chocos published).
- **2026-07-31 — Cron dry-spell fix** (PR #4): India-only cross-source sourcing,
  shallow pages, collect-time dedup/brand gates, foreign-brand deny-list.
- **2026-07-31 — CSP enforced** (PR #5): flipped from Report-Only after clean
  headless-browser passes; verified live.
- **2026-07-31 — Honest landing stats + payload trim + health freshness**
  (PR #5, #6): real catalog-derived stats; /api/products ~16KB; /api/health
  exposes `catalog.{published,lastCreatedAt,stale}`.
