import { SafetyStatus, ProductType } from "@shared/types";
import { EWGService, EWGIngredientData } from "./ewgService";
import { ResearchService, ResearchResult } from "./researchService";
import { IngredientAnalysisService } from "./ingredientAnalysisService";
import { FoodSafetyService, FoodSafetyData } from "./foodSafetyService";
import type { AIProvider, ProviderUsage, ProviderVerdict } from "./aiProvider";
import { GeminiProvider } from "./providers/geminiProvider";
import { OpenAIProvider } from "./providers/openaiProvider";
import { GroqProvider } from "./providers/groqProvider";
import { parseAdditiveCode } from "../utils/additiveCode";
import { analysisCacheKey } from "../utils/cacheKey";
import { looksGarbledIngredientName } from "../utils/ingredientParser";
import { genericDeclarationVerdict } from "./genericDeclarations";
import { PipelineRun, classifyProviderError, statusOf } from "./pipelineRun";
import { supabaseServerKey } from "../../shared/supabaseKeys";

export interface IngredientAnalysis {
  name: string;
  status: SafetyStatus;
  rationale: string;
  description: string;
  edgeCases: string;
  sourceUrl: string;
  confidence: number;
  ewgScore?: number | null;
  productType?: ProductType;
  researchSources?: ResearchResult[];
  suggestedMatches?: string[];
}

/**
 * Thrown when a deadline-aware analysis stops before starting (or pausing
 * toward) a fresh call it could not finish in time. `deadline` lets callers
 * recognise it without relying on the message or on class identity.
 */
export class AnalysisDeadlineError extends Error {
  readonly deadline = true;
  constructor(done: number, total: number) {
    super(`Analysis deadline exceeded after ${done}/${total} ingredients — retry will resume from cache`);
    this.name = "AnalysisDeadlineError";
  }
}

/**
 * No verdict and nothing authoritative to fall back on: nothing was cached
 * and the next run retries. `provider` and `stopRun` let callers recognise it
 * without class identity (as AnalysisDeadlineError's `deadline`); `stopRun`
 * means the provider will fail the same way for every further ingredient of
 * this run (rate limit, 401/403, every model gone, repeated failures), so the
 * caller should stop instead of burning its budget on retries.
 */
export class AnalysisProviderError extends Error {
  readonly provider = true;
  constructor(
    readonly ingredient: string,
    readonly kind: string,
    readonly stopRun: boolean,
    readonly cause?: unknown
  ) {
    super(`AI provider gave no verdict for "${ingredient}" (${kind}); nothing cached, the next run retries it`);
    this.name = "AnalysisProviderError";
  }

  /** The code RateLimitExhaustedError carries, for callers that key on it. */
  get code(): string | undefined {
    return this.kind === "rate_limit" ? "RATE_LIMITED" : undefined;
  }
}

/** What one fresh analysis needs from its caller: the run it belongs to. */
interface AnalysisContext {
  run: PipelineRun;
}

export class AIVettingService {
  private aiProvider: AIProvider | null = null;
  private ewgService: EWGService;
  private foodSafetyService: FoodSafetyService;
  private researchService?: ResearchService;
  private analysisService?: IngredientAnalysisService;
  private providerType: string;

  constructor(
    providerType: "gemini" | "openai" | "groq" = "gemini",
    apiKey?: string,
    googleApiKey?: string,
    googleCxId?: string,
    useAnalysisStorage: boolean = true
  ) {
    this.providerType = providerType;

    if (apiKey) {
      try {
        switch (providerType) {
          case "gemini":
            this.aiProvider = new GeminiProvider(apiKey);
            break;
          case "openai":
            this.aiProvider = new OpenAIProvider(apiKey);
            break;
          case "groq":
            this.aiProvider = new GroqProvider(apiKey);
            break;
          default:
            console.warn(`Unknown provider type: ${providerType}, using Gemini`);
            if (apiKey) this.aiProvider = new GeminiProvider(apiKey);
        }
        console.log(`✅ AI Provider initialized: ${providerType}`);
      } catch (error) {
        console.error(`❌ Failed to initialize ${providerType} provider:`, error);
      }
    } else {
      console.warn(`⚠️  No API key provided for ${providerType}. AI analysis disabled.`);
    }

    this.ewgService = new EWGService();

    // Always registry-only: the additive registry is the only authority for a
    // food status. Its former Google CSE fallback reported found=true for any
    // search hit, which made analyzeFoodIngredient skip ResearchService (the
    // quota-tracked search), so it was deleted rather than left switchable.
    this.foodSafetyService = new FoodSafetyService();

    if (googleApiKey && googleCxId) {
      this.researchService = new ResearchService(googleApiKey, googleCxId);
    }

    if (useAnalysisStorage) {
      try {
        const supabaseUrl = process.env.SUPABASE_URL;
        const supabaseServiceRoleKey = supabaseServerKey();

        if (!supabaseUrl || !supabaseServiceRoleKey) {
          console.warn("⚠️  Ingredient analysis storage disabled: Supabase credentials not configured");
        } else {
          const refreshDays = parseInt(process.env.INGREDIENT_REFRESH_DAYS || "30", 10);
          this.analysisService = new IngredientAnalysisService(refreshDays);
          console.log("✅ Ingredient analysis storage initialized");
        }
      } catch (error) {
        console.warn("⚠️  Failed to initialize ingredient analysis storage:", error);
      }
    }
  }

  // Coalesces concurrent analyses of the same (ingredient, productType) so
  // parallel requests share one AI call and one DB write instead of racing.
  private inFlight = new Map<string, Promise<IngredientAnalysis>>();

  private analysisKey(ingredientName: string, productType: ProductType): string {
    return `${analysisCacheKey(ingredientName)}|${productType}`;
  }

  async analyzeIngredient(
    ingredientName: string,
    productType: ProductType = "cosmetic",
    opts: { run?: PipelineRun } = {}
  ): Promise<IngredientAnalysis> {
    // Without a run of its own (admin and /api/vet-ingredients calls) the
    // request gets the same stickiness a cron run gets across the day
    const run = opts.run || new PipelineRun("adhoc");

    // A generic label declaration has a fixed verdict (E1.12), checked ahead
    // of the cache so a stale AI row for it (scored ~0.2) is never served.
    // Computed, never cached: the cache is shared with deployed code that
    // predates this rule, and must not change that code's verdicts.
    const generic = genericDeclarationVerdict(ingredientName, productType);
    if (generic) {
      run.counts.generic += 1;
      return generic;
    }

    // Step 0: Check permanent storage (cache key is ingredient_name + product_type)
    if (this.analysisService) {
      const storedAnalysis = await this.analysisService.getAnalysis(ingredientName, productType);
      if (storedAnalysis && !this.analysisService.shouldRefreshAnalysis(storedAnalysis)) {
        run.counts.cacheHits += 1;
        console.debug(`Using stored analysis for "${ingredientName}" (${productType})`);
        // The row is keyed by canonical name ("ins 211", "sugar"); the
        // report shows the label's own wording.
        return { ...storedAnalysis, name: ingredientName };
      }
    }

    this.assertRunMayContinue(ingredientName, run);

    // Coalesced and wording-neutral results carry THIS caller's wording
    return { ...(await this.analyzeFresh(ingredientName, productType, { run })), name: ingredientName };
  }

  /**
   * A run stopped by the provider (rate limit, 401/403, every model gone, too
   * many failures in a row) starts no further fresh analysis: nothing is
   * called and nothing is cached. A deadline stop is the caller's own budget
   * and does not take the provider away.
   */
  private assertRunMayContinue(name: string, run: PipelineRun): void {
    if (run.stoppedBy !== null && run.stoppedBy !== "deadline") {
      throw new AnalysisProviderError(name, "run_stopped_" + run.stoppedBy, true);
    }
  }

  /**
   * The name a coded food additive is analyzed under. Every wording of one
   * code shares one cached analysis, so its rationale must describe the
   * SUBSTANCE, not whichever label wording missed the cache first:
   * "Acidity Regulator Acetic Acid INS 260" and "acidity regulator-E260"
   * are both analyzed as "Acetic Acid INS 260". A bare cache key from the
   * refresh cron ("ins 1520") gets a hint instead of a lone number.
   * Damaged names are isolated (own cache key) and analyzed as written.
   */
  private neutralAdditiveName(name: string): string {
    if (looksGarbledIngredientName(name)) return name;
    const parsed = parseAdditiveCode(name);
    if (!parsed) return name;
    const code = `INS ${parsed.code}${parsed.qualifier ? `(${parsed.qualifier})` : ""}`;
    let identity = this.foodSafetyService.registryIdentity(parsed.code);
    // "Sodium Carbonates (Baking Soda family)", "Tartaric Acid (L(+)-)"
    while (identity && /\([^()]*\)/.test(identity)) identity = identity.replace(/\s*\([^()]*\)/g, "");
    const neutral = identity ? `${identity.trim()} ${code}` : /^ins\s/i.test(name.trim()) ? `Food Additive ${code}` : name;
    // Must stay clean and on the same cache row, else analyze as written
    return !looksGarbledIngredientName(neutral) && analysisCacheKey(neutral) === analysisCacheKey(name) ? neutral : name;
  }

  /**
   * Run a fresh (non-cached) analysis. Identical concurrent calls are
   * deduplicated: the second caller awaits the first caller's promise.
   */
  private analyzeFresh(ingredientName: string, productType: ProductType, ctx: AnalysisContext): Promise<IngredientAnalysis> {
    const key = this.analysisKey(ingredientName, productType);
    const pending = this.inFlight.get(key);
    if (pending) {
      ctx.run.counts.coalesced += 1;
      console.debug(`Coalescing concurrent analysis for "${ingredientName}" (${productType})`);
      return pending;
    }

    const isFoodContext = productType === "food" || productType === "supplement";

    if (productType === "unknown") {
      console.warn(`[aiVettingService] product_type="unknown" for "${ingredientName}" — falling back to cosmetic pipeline. Consider re-classifying this product.`);
    }

    const promise = (isFoodContext
      ? this.analyzeFoodIngredient(this.neutralAdditiveName(ingredientName), productType, ctx)
      : this.analyzeCosmeticIngredient(ingredientName, productType, ctx)
    ).finally(() => this.inFlight.delete(key));

    this.inFlight.set(key, promise);
    return promise;
  }

  // Food / supplement pipeline: FoodSafetyService -> food-targeted research -> AI with food prompt
  private async analyzeFoodIngredient(
    ingredientName: string,
    productType: ProductType,
    ctx: AnalysisContext = { run: new PipelineRun("adhoc") }
  ): Promise<IngredientAnalysis> {
    ctx.run.counts.fresh += 1;

    // Step 1: E-number/INS lookup (registry only: it never searches the web)
    const foodData = await this.foodSafetyService.lookupFoodIngredient(ingredientName);
    // A registry status is authoritative: it survives a provider failure
    const authoritative = !!foodData.status;

    // Step 2: Research fallback (FSSAI/FDA/PubMed targeted) - only if food service found nothing
    let researchSources: ResearchResult[] = [];
    if (!foodData.found && this.researchService) {
      console.debug(`Food safety data unavailable for "${ingredientName}", searching regulatory sources...`);
      researchSources = await this.researchService.searchIngredient(ingredientName, "food", ctx.run);
    }

    // Ground additive chemistry: when the registry identified this additive
    // (e.g. INS 296 = Malic Acid), pass the verified identity into the AI
    // prompt as an authoritative source so the model never guesses what an
    // INS/E-number is. (Evidence: ungrounded models misidentify INS numbers.)
    if (foodData.found && foodData.name) {
      researchSources = [
        {
          source: "fda",
          url: foodData.url,
          title: `VERIFIED ADDITIVE IDENTITY: "${ingredientName}" is ${foodData.name}. Do not reinterpret this identity.`,
          snippet: foodData.regulatoryNotes || "",
          relevance: 1,
        },
        ...researchSources,
      ];
    }

    // Step 3: AI analysis with food-specific prompt
    const p = await this.callProvider(
      ctx,
      ingredientName,
      { found: false, score: null, concerns: [] }, // EWG data not relevant for food
      researchSources,
      productType,
      authoritative
    );
    const ai = p.ok ? p.ai : null;

    // Step 4: Combine results - E-number/regulatory data takes precedence over AI status
    const finalStatus: SafetyStatus = foodData.status || (ai ? ai.status : "caution");
    const sourceUrl = foodData.url || `https://fdc.nal.usda.gov/food-search?query=${encodeURIComponent(ingredientName)}`;

    const result: IngredientAnalysis = {
      name: ingredientName,
      status: finalStatus,
      rationale: (ai && ai.rationale) || this.buildFoodRationale(ingredientName, foodData, finalStatus),
      description: (ai && ai.description) || this.buildFoodDescription(ingredientName, finalStatus),
      edgeCases: (ai && ai.edgeCases) || (foodData.concerns.length > 0 ? foodData.concerns.join("; ") : "No specific concerns at normal dietary levels."),
      sourceUrl,
      // 0.85 only for an authoritative registry status; a research hit
      // without a status must not inflate a blind AI verdict past the
      // publish (0.7) gate.
      confidence: authoritative ? 0.85 : ((ai && ai.confidence) || 0.5),
      ewgScore: null, // EWG score is not applicable for food ingredients
      productType,
      researchSources: researchSources.length > 0 ? researchSources : undefined,
    };

    // Step 5: Cache a real verdict only, with (ingredient_name, product_type) composite key
    return this.finalize(ctx, ingredientName, productType, result, { authoritative, cacheable: p.ok && !(ai && ai.degraded) });
  }

  // Cosmetic / personal_care / unknown pipeline: EWG -> research -> AI with cosmetic prompt
  private async analyzeCosmeticIngredient(
    ingredientName: string,
    productType: ProductType,
    ctx: AnalysisContext = { run: new PipelineRun("adhoc") }
  ): Promise<IngredientAnalysis> {
    ctx.run.counts.fresh += 1;

    // Step 1: EWG Skin Deep (off unless EWG_LOOKUP=true; then "not looked up")
    const ewgData = await this.ewgService.searchIngredient(ingredientName, ctx.run);

    let status: SafetyStatus | null = null;
    if (ewgData.score !== null) {
      status = EWGService.getStatusFromScore(ewgData.score) || null;
    }
    // A usable EWG score is authoritative: it survives a provider failure
    const authoritative = !!status;

    const ewgDataUnavailable = !ewgData.found || ewgData.score === null;

    // Step 2: Research fallback - only when EWG has no data
    let researchSources: ResearchResult[] = [];

    if (ewgDataUnavailable && this.researchService) {
      console.debug(`EWG data unavailable for "${ingredientName}", searching research sources...`);
      researchSources = await this.researchService.searchIngredient(ingredientName, "cosmetic", ctx.run);
    } else if (ewgData.found && ewgData.score !== null) {
      console.debug(`EWG data available for "${ingredientName}" (score: ${ewgData.score}), skipping research to save API quota.`);
    }

    // Step 3: AI analysis with cosmetic prompt
    const p = await this.callProvider(ctx, ingredientName, ewgData, researchSources, productType, authoritative);
    const ai = p.ok ? p.ai : null;

    // Step 4: Prefer EWG status if available
    const finalStatus: SafetyStatus = status || (ai ? ai.status : "caution");

    const result: IngredientAnalysis = {
      name: ingredientName,
      status: finalStatus,
      rationale: (ai && ai.rationale) || this.buildRationaleFromEWG(ewgData, finalStatus),
      description: (ai && ai.description) || this.buildDefaultDescription(ingredientName, finalStatus),
      edgeCases: (ai && ai.edgeCases) || this.buildDefaultEdgeCases(ingredientName, finalStatus),
      sourceUrl: ewgData.url,
      // High confidence only when a usable EWG score backs the verdict -
      // found-but-scoreless must NOT inflate a blind AI verdict to 0.9, or it
      // sails past the publish gates (the food path and the batch path
      // already key on authoritative status).
      confidence: authoritative ? 0.9 : ((ai && ai.confidence) || 0.5),
      ewgScore: ewgData.score,
      productType,
      researchSources: researchSources.length > 0 ? researchSources : undefined,
      suggestedMatches: ewgData.suggestedMatches,
    };

    // Step 5: Cache a real verdict only
    return this.finalize(ctx, ingredientName, productType, result, { authoritative, cacheable: p.ok && !(ai && ai.degraded) });
  }

  /**
   * The one provider call of a fresh analysis. Resolves with the verdict, or
   * with { ok: false } when there is none but the caller holds an
   * AUTHORITATIVE status (registry / EWG score) that still stands; throws
   * AnalysisProviderError when there is neither. Every outcome is recorded on
   * the run, and a failure that will repeat (rate limit, 401/403, every model
   * gone, three transient failures in a row) stops the run.
   */
  private async callProvider(
    ctx: AnalysisContext,
    name: string,
    ewgData: any,
    sources: ResearchResult[],
    productType: ProductType,
    authoritative: boolean
  ): Promise<{ ok: true; ai: ProviderVerdict } | { ok: false; kind: string }> {
    const run = ctx.run;
    if (!this.aiProvider) {
      run.markOff("provider");
      return this.noVerdict(run, name, "not_configured", authoritative, false);
    }
    if (!run.allows("provider")) {
      run.skip("provider");
      return this.noVerdict(run, name, "run_stopped", authoritative, true);
    }
    try {
      const ai = await this.aiProvider.analyzeIngredient(name, ewgData, sources, productType);
      run.report("provider", "ok");
      run.addUsage(ai.usage);
      if (ai.degraded) run.counts.degraded += 1;
      return { ok: true, ai };
    } catch (error) {
      const c = this.recordProviderFailure(run, error);
      console.error(`[ai] no verdict for "${name}" (${c.kind}) with ${this.providerType}:`, error);
      return this.noVerdict(run, name, c.kind, authoritative, run.stoppedBy !== null && run.stoppedBy !== "deadline", error);
    }
  }

  /** Classify a provider failure and record it on the run: counters, a layer failure, a stop. */
  private recordProviderFailure(run: PipelineRun, error: unknown): ReturnType<typeof classifyProviderError> {
    const c = classifyProviderError(error);
    run.providerErrors[c.kind] += 1;
    // A truncated or unusable answer still spent tokens
    run.addUsage((error as { usage?: ProviderUsage } | null)?.usage);
    run.report("provider", c.outcome, { status: statusOf(error), reason: c.kind });
    if (c.stop) run.stop(c.stop);
    else if (!run.allows("provider")) run.stop("provider_unavailable"); // the third transient failure in a row
    return c;
  }

  private noVerdict(
    run: PipelineRun,
    name: string,
    kind: string,
    authoritative: boolean,
    stopRun: boolean,
    cause?: unknown
  ): { ok: false; kind: string } {
    run.fallback("provider");
    // The registry/EWG status still stands; finalize() will not cache it
    if (authoritative) return { ok: false, kind };
    throw new AnalysisProviderError(name, kind, stopRun, cause);
  }

  /**
   * The single write point of a fresh analysis. A row is cached only for a
   * real verdict (D0: never a provider failure, degraded output or an
   * authoritative-only fallback with template text); anything else is
   * counted as not cached. `authoritative` is unused here and kept for the
   * verdict lock and the INS validator, which hook in at this point.
   */
  private async finalize(
    ctx: AnalysisContext,
    name: string,
    productType: ProductType,
    fresh: IngredientAnalysis,
    o: { authoritative: boolean; cacheable: boolean }
  ): Promise<IngredientAnalysis> {
    // notCached counts every fresh analysis that wrote nothing (not cacheable, no
    // storage, or the upsert failed): the weekly refresh reads it to tell a
    // renewed row from one that only resolved.
    if (!o.cacheable || !(await this.cacheResult(name, productType, fresh))) ctx.run.counts.notCached += 1;
    return fresh;
  }

  /**
   * Batch path: enrich each uncached ingredient with local authoritative data
   * (additive registry for food, EWG for cosmetic), analyze all of them in one
   * provider call, apply the same status-precedence rules as the sequential
   * path, cache, and return a map keyed by normalized name. A degraded item is
   * left out of the map (and not cached) so the sequential loop analyzes it
   * alone. Throws on any failure - the caller falls back to sequential analysis.
   */
  private async analyzeUncachedBatch(names: string[], productType: ProductType, ctx: AnalysisContext): Promise<Map<string, IngredientAnalysis>> {
    const provider = this.aiProvider;
    if (!(provider instanceof GroqProvider)) throw new Error("Batch analysis requires the Groq provider");
    const run = ctx.run;
    const isFood = productType === "food" || productType === "supplement";

    const items: Array<{ name: string; key: string; context?: string; foodData?: FoodSafetyData; ewgData?: EWGIngredientData }> = [];
    for (const name of names) {
      if (isFood) {
        // Same wording-neutral name as the sequential path: the shared code
        // row must describe the substance, not the first label's wording
        const analyzed = this.neutralAdditiveName(name);
        const foodData = await this.foodSafetyService.lookupFoodIngredient(analyzed);
        items.push({
          name: analyzed,
          key: analysisCacheKey(name),
          foodData,
          context: foodData.found && foodData.name
            ? `Verified additive identity: ${foodData.name}. ${foodData.regulatoryNotes ?? ""}`
            : undefined,
        });
      } else {
        const ewgData = await this.ewgService.searchIngredient(name, run);
        items.push({
          name,
          key: analysisCacheKey(name),
          ewgData,
          context: ewgData.found && ewgData.score !== null ? `EWG Skin Deep score: ${ewgData.score}/10` : undefined,
        });
      }
    }

    let analyses: ProviderVerdict[] & { usage?: ProviderUsage };
    try {
      analyses = await provider.analyzeIngredientsBatch(
        items.map(({ name, context }) => ({ name, context })),
        productType
      );
    } catch (error) {
      // Same bookkeeping as callProvider: a rate limit or a 401 stops the run
      // here, and the sequential fallback then refuses to start any call
      this.recordProviderFailure(run, error);
      throw error;
    }
    run.report("provider", "ok");
    run.addUsage(analyses.usage);

    const map = new Map<string, IngredientAnalysis>();
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const a = analyses[i];
      if (a.degraded) {
        // A coerced answer is never cached; the sequential loop analyzes it alone
        run.counts.degraded += 1;
        continue;
      }
      run.counts.fresh += 1;
      const authoritativeStatus: SafetyStatus | null = isFood
        ? item.foodData?.status ?? null
        : item.ewgData && item.ewgData.score !== null
          ? EWGService.getStatusFromScore(item.ewgData.score) || null
          : null;

      const result: IngredientAnalysis = {
        name: item.name,
        status: authoritativeStatus || a.status,
        rationale: a.rationale,
        description: a.description,
        edgeCases: a.edgeCases,
        sourceUrl: isFood
          ? item.foodData?.url || `https://fdc.nal.usda.gov/food-search?query=${encodeURIComponent(item.name)}`
          : item.ewgData?.url ?? "",
        confidence: authoritativeStatus ? 0.85 : a.confidence,
        ewgScore: isFood ? null : item.ewgData?.score ?? null,
        productType,
      };

      map.set(item.key, await this.finalize(ctx, item.name, productType, result, { authoritative: !!authoritativeStatus, cacheable: true }));
    }
    return map;
  }

  /** Persist an analysis to the shared cache; failures are logged, not fatal. True only when the row was written. */
  private async cacheResult(ingredientName: string, productType: ProductType, result: IngredientAnalysis): Promise<boolean> {
    if (!this.analysisService) return false;
    try {
      await this.analysisService.upsertAnalysis(ingredientName, productType, result);
      console.debug(`Saved analysis for "${ingredientName}" (${productType})`);
      return true;
    } catch (error) {
      console.error(`Failed to save analysis for "${ingredientName}":`, error);
      return false;
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  // Delay between fresh AI calls. Groq's free tier is bound by tokens/minute
  // (8K TPM for gpt-oss-120b), not just requests/minute: at ~1.3K tokens per
  // analysis, sustained throughput is ~5 calls/min. The 2s default relies on
  // the bounded 429 retry to absorb bursts; set AI_CALL_DELAY_MS=10000 for
  // long bulk runs that must stay under the free-tier TPM ceiling.
  private readonly callDelayMs = (() => {
    const configured = parseInt(process.env.AI_CALL_DELAY_MS ?? "2000", 10);
    return Number.isFinite(configured) && configured >= 0 ? configured : 2000;
  })();

  /**
   * One pacing pause (AI_CALL_DELAY_MS). The weekly refresh cron analyzes one
   * ingredient per call, so it never passes through the pacing inside
   * analyzeIngredients and calls this between its refreshes instead.
   */
  async pace(): Promise<void> {
    if (this.callDelayMs > 0) await this.sleep(this.callDelayMs);
  }

  /**
   * Time a fresh analysis may still need once it starts: the research
   * lookups, one model call, a bounded retry. 15s was less than one
   * 20s pacing pause, so production runs ended seconds from Vercel's 300s
   * kill (post-merge review 2026-09-26).
   */
  static readonly FRESH_ANALYSIS_RESERVE_MS = 60_000;

  /**
   * Analyze a list of ingredients. `opts.deadlineAt` (epoch ms) makes the run
   * deadline-aware for serverless callers: a fresh analysis is only STARTED
   * with `opts.reserveMs` left (default FRESH_ANALYSIS_RESERVE_MS; a short
   * budget passes a smaller one), and the pacing pause never runs into that
   * reserve; otherwise the whole call throws AnalysisDeadlineError — the
   * caller skips the product cleanly instead of being killed by the platform.
   * Already-analyzed ingredients stay cached, so a retried product resumes
   * further along each day (self-healing).
   *
   * `opts.run` carries the run's sticky failures and telemetry (default: a
   * fresh ad hoc run). Once the run is stopped by the provider (rate limit,
   * 401/403, every model gone, repeated failures) the next fresh analysis
   * throws AnalysisProviderError with stopRun=true instead of calling the
   * provider again; cache hits and generic declarations are still served.
   */
  async analyzeIngredients(
    ingredientNames: string[],
    productType: ProductType = "cosmetic",
    opts: { deadlineAt?: number; reserveMs?: number; run?: PipelineRun } = {}
  ): Promise<IngredientAnalysis[]> {
    if (ingredientNames.length === 0) return [];
    const run = opts.run || new PipelineRun("adhoc");
    const reserveMs = opts.reserveMs ?? AIVettingService.FRESH_ANALYSIS_RESERVE_MS;
    const deadlineExceeded = (afterMs = 0) =>
      opts.deadlineAt !== undefined && Date.now() + afterMs > opts.deadlineAt - reserveMs;

    // One batched cache lookup for the entire list. Previously this was two
    // queries PER ingredient (one here, one inside analyzeIngredient) — a
    // 20-ingredient product cost 40 round-trips before any AI call.
    let cached = new Map<string, IngredientAnalysis>();
    if (this.analysisService) {
      try {
        cached = await this.analysisService.getAnalysesBatch(ingredientNames, productType);
      } catch (error) {
        console.warn("Batch cache lookup failed — falling back to fresh analysis:", error);
      }
    }

    // Experimental single-call batching (BATCH_ANALYSIS=true): analyze all
    // uncached ingredients in ONE model call, removing per-ingredient pacing
    // delays. Falls back to the sequential loop on any failure.
    if (process.env.BATCH_ANALYSIS === "true" && this.aiProvider instanceof GroqProvider) {
      const keyOf = analysisCacheKey;
      const seen = new Set<string>();
      const uncachedNames = ingredientNames.filter((n) => {
        const k = keyOf(n);
        if (seen.has(k)) return false;
        if (genericDeclarationVerdict(n, productType)) return false; // fixed verdict, no AI
        seen.add(k);
        const hit = cached.get(k);
        return !(hit && (!this.analysisService || !this.analysisService.shouldRefreshAnalysis(hit)));
      });

      if (uncachedNames.length >= 4 && uncachedNames.length <= 12 && !deadlineExceeded() && run.allows("provider")) {
        try {
          const fresh = await this.analyzeUncachedBatch(uncachedNames, productType, { run });
          fresh.forEach((analysis, key) => cached.set(key, analysis));
          console.log(`✅ Batch-analyzed ${fresh.size} ingredients in one call`);
        } catch (error) {
          console.warn("Batch analysis failed — falling back to sequential:", error instanceof Error ? error.message : error);
        }
      }
    }

    const analyses: IngredientAnalysis[] = [];

    for (let i = 0; i < ingredientNames.length; i++) {
      const name = ingredientNames[i];
      const cacheKey = analysisCacheKey(name);

      const hit = cached.get(cacheKey);
      const generic = genericDeclarationVerdict(name, productType);
      // A generic declaration never costs an AI call, so it is never paced
      const isCacheHit = !!generic || !!(hit && (!this.analysisService || !this.analysisService.shouldRefreshAnalysis(hit)));

      let analysis: IngredientAnalysis;
      if (generic) {
        // Fixed verdict (E1.12), ahead of the cache so a stale AI row for it
        // (scored ~0.2) is never served; computed, never cached (see
        // analyzeIngredient)
        run.counts.generic += 1;
        analysis = generic;
      } else if (isCacheHit) {
        // A hit is keyed by canonical name ("ins 211", "sugar") — possibly
        // written by a product that worded it differently. Show THIS label's
        // wording (was the lowercased key: "sugar" beside "Sugar", E4.7).
        run.counts.cacheHits += 1;
        analysis = { ...hit!, name };
      } else {
        this.assertRunMayContinue(name, run);
        if (deadlineExceeded()) {
          throw new AnalysisDeadlineError(analyses.length, ingredientNames.length);
        }
        // A coalesced or wording-neutral result carries THIS label's wording
        analysis = { ...(await this.analyzeFresh(name, productType, { run })), name };
        // Duplicate names later in the list reuse this result instead of
        // paying for a second AI call.
        cached.set(cacheKey, analysis);
      }
      analyses.push(analysis);

      // Pace fresh API calls for the provider's rate limits (see callDelayMs).
      // Cache hits are instant and don't consume rate-limit quota, so pause
      // only when a later ingredient needs a fresh call — and never into the
      // deadline reserve: if that call could not start after the pause, stop
      // now with the budget left for the caller's writes.
      if (!isCacheHit) {
        const freshAhead = ingredientNames.slice(i + 1).some((n) => {
          if (genericDeclarationVerdict(n, productType)) return false;
          const later = cached.get(analysisCacheKey(n));
          return !(later && (!this.analysisService || !this.analysisService.shouldRefreshAnalysis(later)));
        });
        if (freshAhead) {
          if (deadlineExceeded(this.callDelayMs)) {
            throw new AnalysisDeadlineError(analyses.length, ingredientNames.length);
          }
          await this.sleep(this.callDelayMs);
        }
      }
    }

    return analyses;
  }

  private buildFoodRationale(ingredientName: string, foodData: any, status: SafetyStatus): string {
    if (foodData.found && foodData.regulatoryNotes) {
      return `${ingredientName} — ${foodData.regulatoryNotes}${foodData.concerns.length > 0 ? ` Concerns: ${foodData.concerns.join("; ")}.` : ""}`;
    }
    return `${ingredientName} food safety assessment based on available regulatory data. Status: ${status}. Manual review with FDA/EFSA databases recommended for complete assessment.`;
  }

  private buildFoodDescription(ingredientName: string, status: SafetyStatus): string {
    return `${ingredientName} is a food ingredient used in processed and packaged food products.\nFood safety assessment indicates ${status} status based on FDA/EFSA regulatory data.\nConsult current regulatory guidelines for specific use limits and applications.`;
  }

  private buildRationaleFromEWG(ewgData: EWGIngredientData, status: SafetyStatus): string {
    if (ewgData.found && ewgData.score !== null) {
      return `EWG Skin Deep score: ${ewgData.score}/10. ${ewgData.dataAvailability ? `Data availability: ${ewgData.dataAvailability}.` : ""} ${ewgData.concerns.length > 0 ? `Concerns: ${ewgData.concerns.join(", ")}.` : ""}`;
    }
    return `${ewgData.name} requires manual review. EWG Skin Deep data was unavailable. Please research this ingredient using EWG Skin Deep and other reliable sources before publishing.`;
  }

  private buildDefaultDescription(ingredientName: string, status: SafetyStatus): string {
    return `${ingredientName} is a cosmetic ingredient used in various formulations.\nSafety assessment indicates ${status} status based on available data.\nFurther research may be needed to fully understand its safety profile.`;
  }

  private buildDefaultEdgeCases(ingredientName: string, status: SafetyStatus): string {
    if (status === "banned") return "This ingredient should be avoided due to safety concerns.";
    if (status === "caution") return "Use with caution. May cause irritation in sensitive individuals.";
    return "No specific edge cases known. Use as directed.";
  }
}
