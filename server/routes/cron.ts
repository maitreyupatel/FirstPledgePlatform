/**
 * Cron route handlers for automated product ingestion and ingredient refresh.
 *
 * Protected by CRON_SECRET header — set this in Vercel env vars.
 * Vercel sends Authorization: Bearer <CRON_SECRET> on cron invocations.
 */

import { Router, Request, Response } from "express";
import { OpenFoodFactsService, type OFFProduct } from "../services/openFoodFactsService";
import { offServiceOptionsFromEnv, type DiscoveryRecord } from "../services/offHttp";
import { secretsMatch } from "../utils/secretsMatch";
import { AIVettingService } from "../services/aiVettingService";
import { SupabaseStorage } from "../storage/supabaseStorage";
import { createClient, SupabaseClient } from "@supabase/supabase-js";
import { parseIngredients } from "../utils/ingredientParser";
import { brandKey } from "../utils/nameSimilarity";
import {
  ingestOutcome,
  ingestTriggerOf,
  type IngestJob,
  summarizeDiscovery,
  dailyRunOutcome,
  buildRunSummary,
  exhaustedSlotLabels,
  type DiscoverySummary,
  type QueueRunCounts,
} from "../services/ingestTelemetry";
import { evaluatePublishGate, ingredientInputsFromAnalyses } from "../services/publishGate";
import {
  type QueueRow,
  type QueueNote,
  type AttemptResult,
  decodeQueueNote,
  encodeQueueNote,
  orderClaimable,
  claimNote,
  nextQueueState,
  firstNote,
  productFromQueueRow,
  queueInsertOf,
  remainingWork,
  deadlineProgress,
} from "../services/ingestQueue";
import { cacheWindows, planRefresh, type IngredientRef, type StaleRow } from "../services/cacheRefresh";
import { withForcedRefresh } from "../services/analysisContext";
import { PipelineRun } from "../services/pipelineRun";
import { supabaseServerKey } from "../../shared/supabaseKeys";
import type { ProductType } from "@shared/types";

function offSourceToProductType(source: "food" | "beauty"): ProductType {
  return source === "food" ? "food" : "cosmetic";
}

// The CRON_SECRET comparison is constant-time: utils/secretsMatch.ts
export function verifyCronSecret(req: Request, res: Response): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    // Default CLOSED: only an explicit NODE_ENV=development opens the
    // endpoints without a secret. An unset NODE_ENV on a non-Vercel host is
    // a common misconfiguration and must not run unprotected.
    if (process.env.NODE_ENV === "development") {
      console.warn("CRON_SECRET not set — allowing cron request in local development only");
      return true;
    }
    console.error("CRON_SECRET not set — refusing cron request (fail closed)");
    res.status(503).json({ error: "Cron endpoints are not configured" });
    return false;
  }
  const authHeader = String(req.headers["authorization"] ?? "");
  const provided = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : authHeader;
  if (!provided || !secretsMatch(provided, secret)) {
    res.status(401).json({ error: "Unauthorized" });
    return false;
  }
  return true;
}

/**
 * Budget math for refresh-stale-ingredients. Exported for tests.
 *
 * Derives both knobs from CRON_BUDGET_MS instead of the old hardcoded
 * 45s guard + LIMIT 5 (written for the obsolete 60s Hobby limit, and the
 * direct cause of the stale-analysis backlog: 5 rows/week against a
 * 280s budget that could take ~11).
 *
 * - stopAfterMs: don't START a refresh after this much elapsed time. The
 *   margin is worst-case single-refresh latency, not a token buffer: one
 *   refresh can run a pacing pause + one provider call + retry headroom.
 * - fetchLimit: rows to pull, at ~25s per paced refresh.
 */
export function computeRefreshBudget(rawBudgetMs: unknown): { stopAfterMs: number; fetchLimit: number } {
  const budgetMs = Number(rawBudgetMs) > 0 ? Number(rawBudgetMs) : 50_000;
  const WORST_CASE_REFRESH_MS = 120_000;
  const stopAfterMs = Math.max(5_000, budgetMs - WORST_CASE_REFRESH_MS);
  const fetchLimit = Math.max(1, Math.min(40, Math.floor(budgetMs / 25_000)));
  return { stopAfterMs, fetchLimit };
}

// One Supabase client per process — each client initializes its own
// connection state, so per-request construction is wasted work.
let staleRefreshClient: SupabaseClient | null = null;
function getStaleRefreshClient(supabaseUrl: string, supabaseKey: string): SupabaseClient {
  if (!staleRefreshClient) {
    staleRefreshClient = createClient(supabaseUrl, supabaseKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
  }
  return staleRefreshClient;
}


export function buildCronRouter(
  aiVettingService: AIVettingService | null,
  getStorage: () => SupabaseStorage
): Router {
  const router = Router();
  const offService = new OpenFoodFactsService(offServiceOptionsFromEnv(process.env));

  // Run telemetry is fail-open end to end: not even a storage that cannot
  // initialise (missing env) may break or hang a cron response.
  const startRun = async (job: IngestJob, req: Request): Promise<string | null> => {
    try {
      return await getStorage().startIngestRun(job, ingestTriggerOf(req.headers["user-agent"]));
    } catch (err) {
      console.warn(`[ingest_runs] start not recorded (${job}):`, err instanceof Error ? err.message : err);
      return null;
    }
  };
  const finishRun = async (...args: Parameters<SupabaseStorage["finishIngestRun"]>): Promise<void> => {
    try {
      await getStorage().finishIngestRun(...args);
    } catch (err) {
      console.warn("[ingest_runs] finish not recorded:", err instanceof Error ? err.message : err);
    }
  };

  /**
   * GET /api/cron/daily-ingest
   * MUST be GET — Vercel cron scheduler always sends GET requests.
   * Using POST causes Vercel to receive 200 from Express catch-all (index.html)
   * and consider the cron "succeeded" while doing nothing.
   *
   * Budget: CRON_BUDGET_MS (280s in production per vercel.json, under the
   * 300s maxDuration), enforced via deadlineAt inside analyzeIngredients.
   *
   * Order of work: products parked in product_queue by earlier runs first
   * (their finished analyses are cached), then OFF/OBF discovery for whatever
   * the queue did not cover. What this run cannot finish is parked for the next.
   */
  router.get("/daily-ingest", async (req: Request, res: Response) => {
    if (!verifyCronSecret(req, res)) return;

    if (!aiVettingService) {
      res.status(503).json({ error: "AI vetting service not available" });
      return;
    }

    // Durable run record (ingest_runs): Vercel cron logs are ephemeral.
    const runId = await startRun("daily-ingest", req);
    // Per-run sticky failures and telemetry: handed to every analysis below
    // and stored under ingest_runs.detail.pipeline (JSONB, no migration).
    const run = new PipelineRun("daily-ingest");

    // 1 product per run to maximize ingredient coverage per product.
    // Cached ingredients = instant (no delay); fresh ones pay AI_CALL_DELAY_MS
    // pacing each (20s in production for Groq TPM), bounded by budgetMs below.
    const COUNT = Math.min(parseInt(process.env.CRON_PRODUCTS_PER_DAY ?? "1", 10), 2);
    // No hard cap — analyze ALL ingredients. Timeout guard at 50s stops if needed.
    const MAX_INGREDIENTS = 50;

    console.log(`[cron/daily-ingest] START — fetching ${COUNT} products`);
    const startMs = Date.now();
    // Time budget for this run. Must stay ~20s under the platform's function
    // maxDuration (vercel.json) so aborts happen cleanly, never mid-write.
    const budgetMs = Number(process.env.CRON_BUDGET_MS) > 0
      ? Number(process.env.CRON_BUDGET_MS)
      : 50_000;

    const results: Array<{ name: string; status: string; published: boolean; reason?: string }> = [];
    // Prevent multiple products from the same brand in a single run (e.g. 3 Coca-Cola variants)
    const brandsAddedThisRun = new Set<string>();

    // One product of this run: claimed from product_queue (queued != null) or
    // found by a search. `work` is the estimated count of fresh AI calls left.
    type WorkItem = { product: OFFProduct; queued: { row: QueueRow; note: QueueNote } | null; work: number };
    const queueCounts: QueueRunCounts = { claimed: 0, enqueued: 0, released: 0, failed: 0 };
    let queueError: string | undefined;
    const noteQueueError = (err: unknown) => {
      queueError = err instanceof Error ? err.message : String(err);
      console.warn("[cron/daily-ingest] product_queue unavailable:", queueError);
    };

    // Exact match first (barcode, then name + brand), then near-duplicate
    // (spelling variant / word order) so the catalog never collects the same
    // product twice under slightly different OFF record names. Three-valued:
    // a queued row must never be closed as a duplicate because of a DB error.
    let dedupErrors = 0;
    const existsState = async (name: string, brand: string, barcode: string): Promise<"yes" | "no" | "unknown"> => {
      try {
        // Same barcode = same product, whatever the brand string says
        if (barcode && (await getStorage().hasBarcode(barcode))) return "yes";
        if (await getStorage().findByNameAndBrand(name, brand)) return "yes";
        return (await getStorage().hasSimilarProduct(name, brand)) ? "yes" : "no";
      } catch (err) {
        // Uniqueness unknown: skip this candidate (a later run retries it)
        // rather than risk a duplicate or abort the whole run
        dedupErrors++;
        console.warn(`[cron/daily-ingest] duplicate check failed for "${name}", skipping:`, err instanceof Error ? err.message : err);
        return "unknown";
      }
    };

    // 1. The resume queue first: products an earlier run found but could not
    // finish (their finished analyses are cached). Fail-open end to end: an
    // unreadable queue is an empty one, recorded as queueError.
    const known: { [barcode: string]: boolean } = {};
    const claimed: WorkItem[] = [];
    try {
      const storage = getStorage();
      (await storage.queuedBarcodes()).forEach((b) => {
        known[b] = true;
      });
      const rows = orderClaimable(await storage.listClaimableQueue(25), Date.now());
      for (let i = 0; i < rows.length && claimed.length < COUNT; i++) {
        const row = rows[i];
        const prev = decodeQueueNote(row.error_message);
        const product = productFromQueueRow(row);
        if (!product) {
          const s = nextQueueState(prev, { kind: "unusable" }, Date.now());
          await storage.finishQueued(row.id, s.status, encodeQueueNote(s.note), new Date().toISOString());
          queueCounts.failed++;
          continue;
        }
        const state = await existsState(product.name, product.brand, product.barcode);
        if (state === "unknown") continue; // stays pending; dedupErrors counts it
        if (state === "yes") {
          const s = nextQueueState(prev, { kind: "duplicate" }, Date.now());
          await storage.finishQueued(row.id, s.status, encodeQueueNote(s.note), new Date().toISOString());
          continue;
        }
        const note = claimNote(prev, Date.now());
        if (!(await storage.claimQueued(row, encodeQueueNote(note), new Date().toISOString()))) continue; // another run has it
        claimed.push({ product: product, queued: { row: row, note: note }, work: remainingWork(product.ingredientsText, prev) });
      }
    } catch (err) {
      noteQueueError(err);
    }
    queueCounts.claimed = claimed.length;

    // 2. Discovery only for what the queue did not cover.
    let products: OFFProduct[] = [];
    let discovery: DiscoverySummary | null = null; // null: no search was needed
    let discoveryError: string | undefined;
    let skipLabels: string[] = [];
    const need = COUNT - claimed.length;
    if (need > 0) {
      // Search pages that were dry in their last two runs are not searched again
      // for two weeks (read-only; any error just means no skip list).
      try {
        const recent = (await getStorage().recentIngestRuns(40)) as Array<{
          job?: string;
          started_at?: string;
          detail?: { discovery?: DiscoverySummary } | null;
        }>;
        skipLabels = exhaustedSlotLabels(
          recent
            .filter((r) => r.job === "daily-ingest" && typeof r.started_at === "string")
            .map((r) => ({ startedAt: r.started_at as string, discovery: (r.detail && r.detail.discovery) || null })),
          Date.now()
        );
      } catch (_err) {
        /* no skip list: every planned slot is searched */
      }
      // What each search answered (ingest_runs.detail.discovery): a throttled day
      // must never be recorded as an empty catalog.
      const discoveryRecords: DiscoveryRecord[] = [];
      // Discovery shares the run budget but is capped, so search trouble never
      // starves the AI work: 56 s of the 280 s production budget (15 s of 50 s).
      const discoveryDeadline = startMs + Math.min(60_000, Math.max(15_000, Math.floor(budgetMs / 5)));
      try {
        products = await offService.fetchDailyProducts(
          need,
          async (name, brand, barcode) => {
            if (barcode && known[barcode]) return true; // queued, in progress, or given up on
            return (await existsState(name, brand, barcode)) !== "no"; // unknown skips it
          },
          (record) => {
            discoveryRecords.push(record);
          },
          { deadlineAt: discoveryDeadline, skipLabels: skipLabels }
        );
      } catch (err) {
        // Not an immediate stop: the verdict below decides, so a thrown search
        // is recorded with the same evidence as an unanswered one.
        console.error("[cron/daily-ingest] OFF fetch failed:", err);
        discoveryError = String(err);
      }
      discovery = summarizeDiscovery(discoveryRecords);
    }

    const items: WorkItem[] = claimed.concat(
      products.map((p) => ({ product: p, queued: null, work: remainingWork(p.ingredientsText) }))
    );
    console.log(`[cron/daily-ingest] ${claimed.length} from the queue, ${products.length} from OFF`);

    if (items.length === 0) {
      // Nothing to ingest. It is a dry day (no_candidates) only when every
      // search was ANSWERED. Candidates skipped because the DB could not be
      // read, a search that threw, or searches throttled or unanswered all
      // leave the supply unknown: an error, which must not pass the health
      // watch silently.
      const verdict = dailyRunOutcome({ counts: {}, candidates: 0, discovery: discovery, dedupErrors: dedupErrors, discoveryError: discoveryError });
      if (verdict.outcome === "error") {
        await finishRun(runId, "error", {}, {
          error: verdict.message,
          discovery: discovery,
          summary: buildRunSummary(discovery, 0, queueCounts, discoveryError),
          skipLabels: skipLabels,
          queueError: queueError,
        });
        if (discoveryError) res.status(502).json({ error: "Failed to fetch from Open Food Facts", detail: discoveryError });
        else if (dedupErrors > 0) res.status(502).json({ error: "Duplicate checks failed", dedupErrors });
        else res.status(502).json({ error: "Open Food Facts discovery failed", detail: verdict.message });
        return;
      }
      // A discovery that emitted no records at all (a mocked or older
      // service) keeps the exact old record.
      if (!discovery || discovery.records === 0) {
        await finishRun(runId, "no_candidates");
      } else {
        await finishRun(runId, "no_candidates", {}, {
          discovery: discovery,
          summary: buildRunSummary(discovery, 0, queueCounts),
          skipLabels: skipLabels,
          queueError: queueError,
        });
      }
      res.json({ ingested: 0, results: [], message: "No usable products from OFF" });
      return;
    }

    // Least remaining AI work first: within the budget it is better to COMPLETE
    // a 5-ingredient product than to nibble at a 30-ingredient one (a queued
    // product's cached progress counts as done). Larger products still
    // converge across days via the analysis cache and the queue.
    items.sort((a, b) => a.work - b.work);

    // Record an item's outcome in the queue. A claimed row always gets its
    // result; a discovered product is parked only when this run could not
    // finish it (deadline, error, never started). Fail-open: a queue write
    // that fails is recorded in the run detail and never stops the run.
    const settle = async (item: WorkItem, result: AttemptResult): Promise<void> => {
      try {
        if (!item.queued) {
          if (result.kind === "deadline" || result.kind === "error" || result.kind === "not_started") {
            if (await getStorage().enqueueProduct(queueInsertOf(item.product, firstNote(result, Date.now())))) queueCounts.enqueued++;
          }
          return;
        }
        const s = nextQueueState(item.queued.note, result, Date.now());
        await getStorage().finishQueued(item.queued.row.id, s.status, encodeQueueNote(s.note), new Date().toISOString());
        if (s.status === "failed") queueCounts.failed++;
        if (result.kind === "not_started") queueCounts.released++;
      } catch (err) {
        noteQueueError(err);
      }
    };

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const offProduct = item.product;
      // Fresh AI calls the run had made before this item (see the deadline branch)
      const freshBefore = run.counts.fresh;
      // Abort when the budget is spent (buffer before the platform kill)
      if (Date.now() - startMs > budgetMs) {
        run.stop("deadline");
        console.warn("[cron/daily-ingest] Approaching timeout — stopping early");
        for (let j = i; j < items.length; j++) await settle(items[j], { kind: "not_started" });
        break;
      }

      try {
        const existing = await getStorage().findByNameAndBrand(offProduct.name, offProduct.brand);
        if (existing) {
          console.log(`[cron/daily-ingest] Skip "${offProduct.name}" — already in DB`);
          results.push({ name: offProduct.name, status: "skipped", published: false, reason: "already exists" });
          await settle(item, { kind: "duplicate" });
          continue;
        }

        const normalizedBrand = brandKey(offProduct.brand) || offProduct.brand.toLowerCase().trim();
        if (brandsAddedThisRun.has(normalizedBrand)) {
          console.log(`[cron/daily-ingest] Skip "${offProduct.name}" — brand "${offProduct.brand}" already added this run`);
          results.push({ name: offProduct.name, status: "skipped", published: false, reason: "brand already added this run" });
          await settle(item, { kind: "not_started" }); // a later run, not never
          continue;
        }

        const ingredientNames = parseIngredients(offProduct.ingredientsText);
        if (ingredientNames.length === 0) {
          console.warn(`[cron/daily-ingest] Skip "${offProduct.name}" — no parseable ingredients`);
          results.push({ name: offProduct.name, status: "skipped", published: false, reason: "no parseable ingredients" });
          await settle(item, { kind: "unusable" });
          continue;
        }

        // Cap at MAX_INGREDIENTS to stay within time budget
        const toAnalyze = ingredientNames.slice(0, MAX_INGREDIENTS);
        const productType = offSourceToProductType(offProduct.source);
        console.log(`[cron/daily-ingest] Analyzing "${offProduct.name}" (${productType}) — ${toAnalyze.length} ingredients`);

        // Deadline: abort cleanly (product skipped, cache retained) rather
        // than letting Vercel kill the function mid-write at maxDuration.
        // Reserve scaled to the budget: 60s in production (280s budget), 15s
        // for the 50s default outside Vercel, which a fixed 60s would block
        const analyses = await aiVettingService.analyzeIngredients(toAnalyze, productType, {
          deadlineAt: startMs + budgetMs,
          reserveMs: Math.min(60_000, Math.max(15_000, Math.floor(budgetMs / 4))),
          run,
        });

        // One gate for the cron and the admin re-ingest (services/publishGate.ts):
        // overall confidence >= 0.7, no banned ingredient, none below 0.6,
        // no garbled name.
        const gate = evaluatePublishGate(analyses, { totalParsed: ingredientNames.length });
        const shouldPublish = gate.publish;
        const overallConfidence = gate.overallConfidence;

        // A create is two inserts (product row, then ingredient rows): never
        // start one that the platform kill could cut in half. The analyses
        // are cached, so the next run finishes this product in seconds.
        if (Date.now() - startMs > budgetMs) {
          throw Object.assign(new Error("Write deadline passed: product left for the next run (analyses cached)"), {
            deadline: true,
            write: true,
            done: toAnalyze.length,
            total: toAnalyze.length,
          });
        }

        const createdProduct = await getStorage().create({
          name: offProduct.name,
          brand: offProduct.brand,
          productType,
          summary: `AI-vetted via FirstPledge. ${toAnalyze.length} ingredients analyzed from ${offProduct.source === "food" ? "Open Food Facts" : "Open Beauty Facts"} (ODbL license).`,
          imageUrl: offProduct.imageUrl,
          status: shouldPublish ? "published" : "draft",
          ingredients: ingredientInputsFromAnalyses(analyses, productType),
        });

        brandsAddedThisRun.add(normalizedBrand);

        const elapsed = ((Date.now() - startMs) / 1000).toFixed(1);
        console.log(`[cron/daily-ingest] ✅ "${offProduct.name}" → ${shouldPublish ? "published" : "draft"} (conf=${overallConfidence.toFixed(2)}, ${elapsed}s elapsed)`);

        results.push({
          name: offProduct.name,
          status: createdProduct.overallStatus,
          published: shouldPublish,
          reason: shouldPublish
            ? `confidence ${overallConfidence.toFixed(2)}`
            : `draft — ${gate.reasons.join("; ")}`,
        });
        await settle(item, { kind: "created" });
      } catch (err) {
        console.error(`[cron/daily-ingest] Error on "${offProduct.name}":`, err);
        results.push({
          name: offProduct.name,
          status: "error",
          published: false,
          reason: err instanceof Error ? err.message : "unknown error",
        });
        // A provider-wide rate limit says nothing about this product: it keeps
        // its attempt, and starting the next one would only hit the same wall
        const rl = err as { code?: string; cause?: { code?: string } } | null;
        if (rl && (rl.code === "RATE_LIMITED" || (rl.cause && rl.cause.code === "RATE_LIMITED"))) {
          for (let j = i; j < items.length; j++) await settle(items[j], { kind: "not_started" });
          break;
        }
        // Out of time: starting the next product would fire a fresh AI call
        // straight after this one's (no pacing pause) and cannot finish anyway
        const dl = err as { deadline?: unknown; write?: unknown; stopRun?: unknown } | null;
        if (dl && dl.deadline === true) {
          run.stop("deadline");
          // The attempt was charged at claim. An item that made no fresh AI call
          // (it started inside the reserve), or that only got what an earlier item
          // of this run left over (CRON_PRODUCTS_PER_DAY=2), did not get a fair
          // run: refund it like a never-started item, so a heavy product is not
          // given up on after a few analyses. A write deadline keeps the charge
          // (the analysis is finished and cached).
          if (dl.write !== true && (run.counts.fresh === freshBefore || freshBefore > 0)) {
            for (let j = i; j < items.length; j++) await settle(items[j], { kind: "not_started" });
            break;
          }
          const progress = deadlineProgress(err);
          await settle(item, { kind: "deadline", write: dl.write === true, done: progress.done, total: progress.total });
          for (let j = i + 1; j < items.length; j++) await settle(items[j], { kind: "not_started" });
          break;
        }
        // The provider is down for the rest of the run (rate limit, 401/403,
        // every model gone): the service already recorded run.stoppedBy. That
        // says nothing about this product, so it keeps its attempt, and the
        // next product's fresh analyses would only fail the same way
        if (dl && dl.stopRun === true) {
          for (let j = i; j < items.length; j++) await settle(items[j], { kind: "not_started" });
          break;
        }
        await settle(item, { kind: "error", msg: err instanceof Error ? err.message : "unknown error" });
      }
    }

    const totalElapsed = ((Date.now() - startMs) / 1000).toFixed(1);
    const created = results.filter((r) => r.status !== "error" && r.status !== "skipped");
    const counts = {
      productsCreated: created.length,
      published: created.filter((r) => r.published).length,
      drafts: created.filter((r) => !r.published).length,
      skipped: results.filter((r) => r.status === "skipped").length,
      // e.g. a product abandoned at the deadline — invisible before this log
      failed: results.filter((r) => r.status === "error").length,
    };
    const verdict = dailyRunOutcome({ counts: counts, candidates: items.length, discovery: discovery, dedupErrors: dedupErrors, discoveryError: discoveryError });
    await finishRun(runId, verdict.outcome, counts, {
      results,
      elapsed_s: Number(totalElapsed),
      error: verdict.message,
      discovery: discovery,
      summary: buildRunSummary(discovery, items.length, queueCounts, discoveryError),
      skipLabels: skipLabels,
      queue: queueCounts,
      queueError: queueError,
      pipeline: run.toJSON(),
    });
    console.log(`[cron/daily-ingest] DONE in ${totalElapsed}s — ${results.filter(r => r.published).length} published`);

    res.json({
      ingested: results.filter((r) => r.status !== "error" && r.status !== "skipped").length,
      published: results.filter((r) => r.published).length,
      elapsed_s: totalElapsed,
      results,
      queue: queueCounts,
    });
  });

  /**
   * GET /api/cron/refresh-stale-ingredients
   * MUST be GET — same reason as daily-ingest above.
   * Scheduled: weekly on Sunday at 02:00 UTC.
   * Row count and elapsed-time guard both derive from CRON_BUDGET_MS
   * (see computeRefreshBudget) — 280s in production per vercel.json.
   */
  router.get("/refresh-stale-ingredients", async (req: Request, res: Response) => {
    if (!verifyCronSecret(req, res)) return;

    if (!aiVettingService) {
      res.status(503).json({ error: "AI vetting service not available" });
      return;
    }

    const supabaseUrl = process.env.SUPABASE_URL;
    const supabaseKey = supabaseServerKey();
    if (!supabaseUrl || !supabaseKey) {
      res.status(503).json({ error: "Supabase not configured" });
      return;
    }

    const supabase = getStaleRefreshClient(supabaseUrl, supabaseKey);
    const runId = await startRun("refresh-stale-ingredients", req);

    const windows = cacheWindows(process.env);
    const cutoff = new Date(Date.now() - windows.refreshDays * 24 * 60 * 60 * 1000).toISOString();
    const { stopAfterMs, fetchLimit } = computeRefreshBudget(process.env.CRON_BUDGET_MS);

    // Every row past the refresh window, oldest first (bounded: 5 pages of
    // 1000). Which of them to renew, and in what order, is planRefresh's job.
    // It also skips the rows that would stay "oldest stale" for good: legacy
    // keys ("preservative-e211", now "ins 211") and generic declarations
    // (fixed verdict, never cached) are never rewritten by a refresh.
    const PAGE = 1000;
    const due: StaleRow[] = [];
    for (let page = 0; page < 5; page++) {
      const { data: rows, error } = await supabase
        .from("ingredient_analyses")
        .select("ingredient_name, product_type, last_analyzed_at")
        .lt("last_analyzed_at", cutoff)
        .order("last_analyzed_at", { ascending: true })
        .range(page * PAGE, page * PAGE + PAGE - 1);
      if (error) {
        console.error("[cron/refresh-stale-ingredients] DB error:", error);
        await finishRun(runId, "error", {}, { error: error.message });
        res.status(500).json({ error: error.message });
        return;
      }
      const batch = (rows ?? []) as StaleRow[];
      for (let i = 0; i < batch.length; i++) due.push(batch[i]);
      if (batch.length < PAGE) break; // no more due rows
    }

    // Which due rows any stored product uses. Fail-open: without it the plan
    // falls back to oldest first, which is what this cron always did.
    let refs: IngredientRef[] | null = null;
    try {
      refs = await getStorage().ingredientReferences();
    } catch (err) {
      console.warn(
        "[cron/refresh-stale-ingredients] ingredient references unavailable, refreshing oldest first:",
        err instanceof Error ? err.message : err
      );
    }
    const plan = planRefresh(due, refs, fetchLimit, Date.now());
    const planDetail = {
      mode: plan.mode,
      due: plan.due,
      skipped: plan.skipped,
      reuseDays: windows.reuseDays,
      refreshDays: windows.refreshDays,
    };
    console.log(`[cron/refresh-stale-ingredients] ${plan.picks.length} of ${due.length} due ingredients to refresh (${plan.mode})`);

    if (plan.picks.length === 0) {
      await finishRun(runId, "ok", {}, { plan: planDetail });
      res.json({ refreshed: 0, message: "No stale ingredients" });
      return;
    }

    const refreshed: string[] = [];
    const failed: string[] = [];
    const refreshStartMs = Date.now();

    // One run for the whole job: sticky provider failures and telemetry
    // (ingest_runs.detail.pipeline), shared by every refresh below.
    const run = new PipelineRun("refresh-stale-ingredients");

    for (let i = 0; i < plan.picks.length; i++) {
      const row = plan.picks[i];
      // The service stopped the run (rate limit, 401/403, every model gone):
      // every further refresh would fail the same way
      if (run.stopped) break;
      // Each refresh is a fresh AI call, so space them as analyzeIngredients
      // does (AI_CALL_DELAY_MS). Before the budget check below: a refresh is
      // never started after the pause without the time to finish.
      if (i > 0) await aiVettingService.pace();
      // Elapsed-time guard: never START a refresh that couldn't finish its
      // worst case (a pacing pause, one provider call and its retries) inside the budget —
      // being killed mid-write is the failure mode this protects against.
      if (Date.now() - refreshStartMs > stopAfterMs) {
        run.stop("deadline");
        console.warn("[cron/refresh-stale] Budget exhausted — stopping early");
        break;
      }
      try {
        const pt = (row.product_type || "cosmetic") as ProductType;
        // Forced: a row younger than the ingest reuse window would otherwise
        // come straight back from the cache while this run reports it renewed
        const notCachedBefore = run.counts.notCached;
        await withForcedRefresh(() => aiVettingService.analyzeIngredient(row.ingredient_name, pt, { run }));
        // A call that resolved without writing (provider failure on a registry-backed
        // row, a degraded answer, a failed upsert) did not renew the row: it is not
        // refreshed, it stays due, and the run records the failure
        if (run.counts.notCached > notCachedBefore) {
          failed.push(row.ingredient_name);
        } else {
          refreshed.push(`${row.ingredient_name} (${pt})`);
        }
      } catch (err) {
        console.error(`[cron/refresh-stale] Failed for "${row.ingredient_name}":`, err);
        failed.push(row.ingredient_name);
        // No provider left for this run: the remaining rows wait for next week
        if ((err as { stopRun?: boolean } | null)?.stopRun === true) break;
      }
    }

    const refreshCounts = { refreshed: refreshed.length, failed: failed.length };
    await finishRun(runId, ingestOutcome(refreshCounts), refreshCounts, {
      refreshed,
      failed,
      plan: planDetail,
      pipeline: run.toJSON(),
    });
    res.json({ refreshed: refreshed.length, failed: failed.length, names: refreshed });
  });

  return router;
}
