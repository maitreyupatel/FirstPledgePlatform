import cors from "cors";
import express from "express";
import rateLimit from "express-rate-limit";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

// Load .env for local runs, never under Vitest: the developer .env points at
// PRODUCTION, and dotenv fills every key a test deleted or left unset.
if (!process.env.VITEST) dotenv.config();

import {
  VetIngredientResult,
  VetIngredientsRequest,
  SafetyStatus,
} from "../shared/types";
import { describeSupabaseKeys, keyKind, supabaseServerKey } from "../shared/supabaseKeys";
import { SupabaseStorage } from "./storage/supabaseStorage";
import { buildSourceUrl as buildEwgSourceUrl } from "./utils/ewgUrlBuilder";
import { AIVettingService } from "./services/aiVettingService";
import { withForcedRefresh } from "./services/analysisContext";
import { aggregateDiscovery, type DiscoverySummary } from "./services/ingestTelemetry";
import { queueStats, decodeQueueNote, sourceOfQueueRow, QUEUE_MAX_ATTEMPTS } from "./services/ingestQueue";
import { cacheWindows } from "./services/cacheRefresh";
import { requireAuth, optionalAuth } from "./middleware/auth";
import { jsonProduct, jsonText } from "./middleware/jsonBody";
import { apiErrorHandler } from "./middleware/errorHandler";
import { apiLimiter, cronLimiter } from "./middleware/rateLimit";
import { buildCronRouter } from "./routes/cron";
import { buildAdminReingestRouter } from "./routes/adminReingest";
import { summarizeIngestRun } from "./services/ingestTelemetry";
import { deriveHealthStatus, type HealthVerdict } from "./services/healthStatus";
import { fromZodError } from "zod-validation-error";
import {
  productCreateSchema,
  productUpdateSchema,
  productTypeSchema,
  vetIngredientsSchema,
  MAX_VET_INGREDIENT_LINES,
} from "./validation/productSchemas";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT ?? 3000);
const CLIENT_ORIGIN = process.env.CLIENT_ORIGIN ?? "http://localhost:5173";

// Initialize the AI vetting service
// Default to Groq for generous free tier (14,400 requests/day, 30 requests/minute)
const aiProviderType = (process.env.AI_PROVIDER || "groq") as "gemini" | "openai" | "groq";
const geminiApiKey = process.env.GEMINI_API_KEY;
const openaiApiKey = process.env.OPENAI_API_KEY;
const groqApiKey = process.env.GROQ_API_KEY;
const googleApiKey = process.env.GOOGLE_API_KEY;
const googleCxId = process.env.GOOGLE_CX_ID;

// Validate AI provider configuration
if (!["groq", "gemini", "openai"].includes(aiProviderType)) {
  console.warn(`⚠️  Invalid AI_PROVIDER "${aiProviderType}". Defaulting to "groq".`);
}

// Select API key based on provider
let aiApiKey: string | undefined;
switch (aiProviderType) {
  case "openai":
    aiApiKey = openaiApiKey;
    if (!aiApiKey) {
      console.warn(`⚠️  AI_PROVIDER is set to "openai" but OPENAI_API_KEY is not set. AI vetting will use fallback keyword matching.`);
    }
    break;
  case "groq":
    aiApiKey = groqApiKey;
    if (!aiApiKey) {
      console.warn(`⚠️  AI_PROVIDER is set to "groq" but GROQ_API_KEY is not set. AI vetting will use fallback keyword matching.`);
    }
    break;
  case "gemini":
  default:
    aiApiKey = geminiApiKey;
    if (!aiApiKey) {
      console.warn(`⚠️  AI_PROVIDER is set to "gemini" but GEMINI_API_KEY is not set. AI vetting will use fallback keyword matching.`);
    }
    break;
}

let aiVettingService: AIVettingService | null = null;

try {
  if (aiApiKey) {
    const useAnalysisStorage = process.env.USE_SUPABASE_STORAGE === "true";
    aiVettingService = new AIVettingService(aiProviderType, aiApiKey, googleApiKey, googleCxId, useAnalysisStorage);
    console.log(`✅ AI Vetting Service initialized with ${aiProviderType.toUpperCase()} provider`);
    if (aiProviderType === "groq") {
      console.log(`   📊 Groq free tier: 14,400 requests/day, 30 requests/minute`);
    }
  } else {
    console.warn(`⚠️  ${aiProviderType.toUpperCase()}_API_KEY not set. AI vetting will use fallback keyword matching.`);
    if (aiProviderType === "groq") {
      console.warn(`   💡 Get your free Groq API key at: https://console.groq.com`);
      console.warn(`   💡 Add GROQ_API_KEY=your_key to your .env file`);
    }
  }
} catch (error) {
  console.error("❌ Failed to initialize AI Vetting Service:", error);
}

const app = express();
// No framework fingerprint in responses (2026-12 hardening)
app.disable("x-powered-by");

// Behind Vercel's proxy the client IP arrives in X-Forwarded-For. Without
// trust proxy, express-rate-limit keys every request on the proxy IP —
// one shared bucket for all users (and a validation error on v8+).
app.set("trust proxy", 1);

// Note: Supabase validation is now done lazily in getStorage() function
// This allows the Express app to start even if Supabase is not configured
// Routes will handle errors gracefully

// Initialize Supabase storage (mandatory)
// Use a function to initialize storage lazily to avoid crashing the function on startup
let storage: SupabaseStorage | null = null;
let storageInitError: Error | null = null;

function getStorage(): SupabaseStorage {
  // If we already have an initialization error, throw it
  if (storageInitError) {
    throw storageInitError;
  }
  
  // If storage is already initialized, return it
  if (storage) {
    return storage;
  }
  
  // Try to initialize storage
  try {
    console.log("Initializing Supabase storage...");
    console.log("SUPABASE_URL:", process.env.SUPABASE_URL ? "✅ Set" : "❌ Missing");
    const serverKey = supabaseServerKey();

    if (!process.env.SUPABASE_URL || !serverKey) {
      const error = new Error("Missing required Supabase environment variables. Check SUPABASE_URL and SUPABASE_SECRET_KEY (or legacy SUPABASE_SERVICE_ROLE_KEY).");
      storageInitError = error;
      throw error;
    }
    
    storage = new SupabaseStorage();
    console.log("✅ Supabase storage initialized successfully");
    return storage;
  } catch (error) {
    const errorMessage = `
❌ CRITICAL: Failed to initialize Supabase storage.

Error: ${error instanceof Error ? error.message : String(error)}
Stack: ${error instanceof Error ? error.stack : "N/A"}

Please verify your Supabase credentials are correct in Vercel environment variables.
    `.trim();
    console.error(errorMessage);
    
    // Store the error so we don't keep trying to initialize
    storageInitError = error instanceof Error ? error : new Error(String(error));
    throw storageInitError;
  }
}

// Request logging middleware (for debugging)
app.use((req, res, next) => {
  console.log(`${new Date().toISOString()} ${req.method} ${req.path}`);
  next();
});

app.use(
  cors({
    origin: CLIENT_ORIGIN.split(","),
    credentials: true,
  }),
);
// No app-wide JSON parser: one ran before routing and before auth, so a
// single anonymous request could crash the process (GHSA-27r3-jxmh-p828).
// Routes that read req.body parse it themselves, after requireAuth
// (middleware/jsonBody.ts).

// Rate limits, per client IP (middleware/rateLimit.ts). After cors, so CORS
// preflights are answered before any limiter. /api/health is exempt; cron
// has its own, much lower limit.
app.use("/api/cron", cronLimiter);
app.use("/api", apiLimiter);

app.get("/api/health", async (_req, res) => {
  // Catalog freshness rides along so external monitors can detect a silent
  // cron dry spell (the July 2026 one went unnoticed for 6 days) without
  // credentials. Product names/dates are public data. Best-effort: a DB
  // hiccup must not fail the liveness check itself.
  // Memoized 60s per instance: public + unauthenticated, and each fresh
  // computation is 5 DB queries (E7.9).
  const now = Date.now();
  if (!healthMemo || now - healthMemo.at > 60_000) {
    const body = await computeHealthBody(now);
    healthMemo = { at: now, body, verdict: deriveHealthStatus(body) };
  }
  // Always HTTP 200: this is also the liveness probe. Monitors read the
  // verdict: status "degraded" plus machine-readable reasons (healthStatus.ts).
  const { status, reasons, warnings } = healthMemo.verdict;
  res.json({ status, reasons, warnings, timestamp: new Date(now).toISOString(), ...healthMemo.body });
});

type HealthBody = {
  catalog: Record<string, unknown>;
  ingest: ReturnType<typeof summarizeIngestRun> | { error: string } | null;
};

let healthMemo: { at: number; body: HealthBody; verdict: HealthVerdict } | null = null;

async function computeHealthBody(now: number): Promise<HealthBody> {
  // A failed read is reported as { error: "unavailable" }, never as an
  // absent field: "the DB is unreachable" must not look like "no run log
  // yet" to the watch (review 2026-09-26). The verdict marks it degraded.
  let catalog: Record<string, unknown>;
  try {
    // Freshness over ALL statuses (E4.10): a draft is a successful ingest,
    // so counting only published rows read draft-heavy days as an outage.
    const f = await getStorage().catalogFreshness();
    // stale=true after 72h with no new product of any status — computed
    // server-side so a plain keyword monitor can alert on '"stale":true'.
    const stale = f.lastCreatedAt !== null && now - new Date(f.lastCreatedAt).getTime() > 72 * 60 * 60 * 1000;
    catalog = { ...f, stale };
  } catch {
    catalog = { error: "unavailable" };
  }
  // Latest daily-ingest run (ingest_runs): did the cron actually RUN, and
  // how did it end? Outcome and timing only — run detail is admin-only.
  // Scheduled runs only: an operator's manual run must not stand in for a
  // missed Vercel invocation.
  let ingest: ReturnType<typeof summarizeIngestRun> | { error: string } | null;
  try {
    const run = await getStorage().lastIngestRun("daily-ingest", { scheduledOnly: true });
    ingest = run ? summarizeIngestRun(run, now) : null;
  } catch {
    ingest = { error: "unavailable" };
  }
  return { catalog, ingest };
}

// Diagnostic endpoint — dev only, do not expose in production
app.get("/api/debug/storage", (_req, res, next) => {
  if (process.env.NODE_ENV !== 'development') {
    res.status(404).json({ error: "Not found" });
    return;
  }
  next();
}, (_req2, res) => {
  // This endpoint should never throw - it's for diagnostics
  const hasUrl = !!process.env.SUPABASE_URL;
  const hasKey = !!supabaseServerKey();
  const storageReady = !!storage;
  const hasInitError = !!storageInitError;
  
  // Try to get storage info without throwing
  let storageInfo: any = {
    initialized: storageReady,
    hasInitError: hasInitError,
    initErrorMessage: storageInitError?.message || null
  };
  
  // Try to initialize if not already done (for testing)
  if (!storageReady && !hasInitError && hasUrl && hasKey) {
    try {
      const testStorage = getStorage();
      storageInfo.initialized = !!testStorage;
    } catch (err) {
      storageInfo.hasInitError = true;
      storageInfo.initErrorMessage = err instanceof Error ? err.message : String(err);
    }
  }
  
  res.json({
    status: "ok",
    storage: storageInfo,
    environment: {
      hasSupabaseUrl: hasUrl,
      hasServiceRoleKey: hasKey,
      nodeEnv: process.env.NODE_ENV || "not set",
      vercel: process.env.VERCEL || "not set"
    }
  });
});

// Public routes — optionalAuth so admins can pass includeUnpublished=true
app.get("/api/products", optionalAuth, async (req, res) => {
  try {
    const storageInstance = getStorage();
    // includeUnpublished requires the ADMIN role — any self-registered
    // account is authenticated, but drafts are admin-only data.
    const isAdmin = (req as any).user?.role === "admin";
    const includeUnpublished = isAdmin && req.query.includeUnpublished === "true";

    let productType: string | undefined;
    if (req.query.productType !== undefined) {
      const parsedType = productTypeSchema.safeParse(req.query.productType);
      if (!parsedType.success) {
        res.status(400).json({ error: "Invalid productType" });
        return;
      }
      productType = parsedType.data;
    }
    if (process.env.NODE_ENV === 'development') {
      console.log("Fetching products, includeUnpublished:", includeUnpublished, "productType:", productType);
    }
    const products = await storageInstance.list({ includeUnpublished, productType: productType as any });
    console.log(`Found ${products.length} products`);
    // Public catalog is edge-cacheable: same response for every anonymous
    // visitor. Anything that MIGHT be an admin view stays private — the edge
    // keys on the URL, so an anonymous hit on the admin dashboard's own URL
    // (?includeUnpublished=true) must not seed a published-only copy there.
    const anonymousPublicView = !req.headers.authorization && req.query.includeUnpublished === undefined;
    res.set(
      "Cache-Control",
      anonymousPublicView ? "public, s-maxage=60, stale-while-revalidate=300" : "private, no-store",
    );
    res.json(products);
  } catch (error) {
    console.error("Error in /api/products:", error);
    // Public endpoint: the error text (configuration names, storage messages)
    // is for the server log and local development only.
    res.status(500).json({
      error: "Failed to list products",
      ...(process.env.NODE_ENV === "development"
        ? { details: error instanceof Error ? error.message : String(error) }
        : {}),
    });
  }
});

app.get("/api/products/:id", optionalAuth, async (req, res) => {
  try {
    const storageInstance = getStorage();
    // includeUnpublished requires the ADMIN role (drafts are admin-only data)
    const isAdmin = (req as any).user?.role === "admin";
    const includeUnpublished = isAdmin && req.query.includeUnpublished === "true";
    const product = await storageInstance.getById(req.params.id, { includeUnpublished });

    if (!product) {
      res.status(404).json({ error: "Product not found" });
      return;
    }

    res.json(product);
  } catch (error) {
    console.error("Error fetching product:", error);
    res.status(500).json({
      error: "Failed to fetch product",
      ...(process.env.NODE_ENV === "development"
        ? { details: error instanceof Error ? error.message : String(error) }
        : {}),
    });
  }
});

// Admin routes (auth required)
app.post("/api/products", requireAuth, jsonProduct, async (req, res) => {
  const parsed = productCreateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: "Invalid product payload",
      details: fromZodError(parsed.error).message,
    });
    return;
  }

  try {
    const storageInstance = getStorage();
    const product = await storageInstance.create(parsed.data);

    res.status(201).json(product);
  } catch (err) {
    console.error("Error creating product:", err);
    res.status(400).json({
      error: "Unable to create product",
      details: err instanceof Error ? err.message : String(err)
    });
  }
});

app.patch("/api/products/:id", requireAuth, jsonProduct, async (req, res) => {
  const parsed = productUpdateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: "Invalid product payload",
      details: fromZodError(parsed.error).message,
    });
    return;
  }

  try {
    const storageInstance = getStorage();
    const product = await storageInstance.update(req.params.id, parsed.data);

    if (!product) {
      res.status(404).json({ error: "Product not found" });
      return;
    }

    res.json(product);
  } catch (error) {
    console.error("Error updating product:", error);
    res.status(500).json({ 
      error: "Failed to update product",
      details: error instanceof Error ? error.message : String(error)
    });
  }
});

app.delete("/api/products/:id", requireAuth, async (req, res) => {
  try {
    const storageInstance = getStorage();
    const deleted = await storageInstance.delete(req.params.id);
    if (!deleted) {
      res.status(404).json({ error: "Product not found" });
      return;
    }

    res.status(204).send();
  } catch (error) {
    console.error("Error deleting product:", error);
    res.status(500).json({ 
      error: "Failed to delete product",
      details: error instanceof Error ? error.message : String(error)
    });
  }
});

app.post("/api/products/:id/edit", requireAuth, async (req, res) => {
  try {
    const storageInstance = getStorage();
    const draft = await storageInstance.createDraftFromProduct(req.params.id);
    if (!draft) {
      res.status(404).json({ error: "Product not found" });
      return;
    }

    res.status(201).json(draft);
  } catch (error) {
    console.error("Error creating draft:", error);
    res.status(500).json({ 
      error: "Failed to create draft",
      details: error instanceof Error ? error.message : String(error)
    });
  }
});

app.post("/api/products/:id/merge", requireAuth, async (req, res) => {
  try {
    const storageInstance = getStorage();
    const merged = await storageInstance.mergeDraftIntoOriginal(req.params.id);
    if (!merged) {
      res.status(404).json({ error: "Draft not found or invalid" });
      return;
    }

    res.json(merged);
  } catch (error) {
    console.error("Error merging draft:", error);
    res.status(500).json({ 
      error: "Failed to merge draft",
      details: error instanceof Error ? error.message : String(error)
    });
  }
});

// AI-spend budget: vet-ingredients and the single-ingredient refresh share
// it. Mounted after requireAuth, so it is keyed per admin identity, not per
// network (the general per-IP /api limit applies as well).
const vetIngredientsLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  keyGenerator: (req) => "user:" + String((req as any).user?.id ?? "unknown"),
  message: { error: "Too many requests. Please wait a minute before trying again." },
});

// Admin API for ingredient analysis management
app.get("/api/admin/ingredient-analyses/:name", requireAuth, async (req, res) => {
  try {
    if (!aiVettingService || !(aiVettingService as any).analysisService) {
      return res.status(503).json({ error: "Ingredient analysis storage not available" });
    }

    const analysisService = (aiVettingService as any).analysisService;
    // Cache rows are keyed by (name, product_type) — food analyses are
    // unreachable without the type. Default cosmetic for back-compat.
    const typeParam = productTypeSchema.safeParse(req.query.productType ?? "cosmetic");
    if (!typeParam.success) {
      return res.status(400).json({ error: "Invalid productType" });
    }
    const analysis = await analysisService.getAnalysis(req.params.name, typeParam.data);

    if (!analysis) {
      return res.status(404).json({ error: "Analysis not found" });
    }

    res.json(analysis);
  } catch (error) {
    console.error("Error fetching analysis:", error);
    res.status(500).json({ error: "Failed to fetch analysis" });
  }
});

app.post("/api/admin/ingredient-analyses/:name/refresh", requireAuth, vetIngredientsLimiter, async (req, res) => {
  try {
    if (!aiVettingService) {
      return res.status(503).json({ error: "AI Vetting Service not available" });
    }

    // Force re-analysis with the correct pipeline for the ingredient's type
    const typeParam = productTypeSchema.safeParse(req.query.productType ?? "cosmetic");
    if (!typeParam.success) {
      return res.status(400).json({ error: "Invalid productType" });
    }
    // Forced: the cache would otherwise answer for any row inside the ingest
    // reuse window (INGEST_REUSE_DAYS), and an admin who presses refresh
    // expects a fresh analysis. (Local consts: the module-level service
    // variable is not narrowed inside the closure.)
    const ai = aiVettingService;
    const type = typeParam.data;
    const analysis = await withForcedRefresh(() => ai.analyzeIngredient(req.params.name, type));
    res.json(analysis);
  } catch (error) {
    console.error("Error refreshing analysis:", error);
    res.status(500).json({ error: "Failed to refresh analysis" });
  }
});

app.get("/api/admin/ingredient-analyses", requireAuth, async (req, res) => {
  try {
    if (!aiVettingService || !(aiVettingService as any).analysisService) {
      return res.status(503).json({ error: "Ingredient analysis storage not available" });
    }

    const analysisService = (aiVettingService as any).analysisService;
    const supabase = (analysisService as any).supabase;
    
    const page = parseInt(req.query.page as string || "1", 10);
    const limit = parseInt(req.query.limit as string || "50", 10);
    const offset = (page - 1) * limit;

    const { data, error, count } = await supabase
      .from("ingredient_analyses")
      .select("*", { count: "exact" })
      .order("updated_at", { ascending: false })
      .range(offset, offset + limit - 1);

    if (error) {
      throw error;
    }

    res.json({
      data: data || [],
      pagination: {
        page,
        limit,
        total: count || 0,
        totalPages: Math.ceil((count || 0) / limit),
      },
    });
  } catch (error) {
    console.error("Error listing analyses:", error);
    res.status(500).json({ error: "Failed to list analyses" });
  }
});

// Admin-only (CLAUDE.md contract): vetting triggers AI/search spend and writes
// to the shared analysis cache — not something anonymous callers may drive.
app.post("/api/vet-ingredients", requireAuth, vetIngredientsLimiter, jsonText, async (req, res) => {
  const parsedPayload = vetIngredientsSchema.safeParse(req.body);
  if (!parsedPayload.success) {
    res.status(400).json({
      error: "ingredientsText is required",
      details: fromZodError(parsedPayload.error).message,
    });
    return;
  }
  const payload: VetIngredientsRequest = parsedPayload.data;

  const lines = payload.ingredientsText
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean);

  if (lines.length === 0) {
    res.status(400).json({ error: "No valid ingredients found" });
    return;
  }

  if (lines.length > MAX_VET_INGREDIENT_LINES) {
    res.status(400).json({
      error: `Too many ingredients: ${lines.length}. Maximum per request is ${MAX_VET_INGREDIENT_LINES}.`,
    });
    return;
  }

  try {
    let results: VetIngredientResult;

    if (aiVettingService) {
      // Use real AI analysis
      console.log(`🤖 Analyzing ${lines.length} ingredient(s) with AI...`);
      
      const productType = payload.productType ?? "cosmetic";
      const analyses = await aiVettingService.analyzeIngredients(lines, productType);
      
      // The source URL is the one the pipeline chose (a curated registry page,
      // the EWG page, or the regulation a generic declaration rests on). It is
      // returned as is: a search-engine first hit used to replace it here.
      const ingredients = analyses.map((analysis) => {
        const sourceUrl = analysis.sourceUrl;

        return {
          id: cryptoRandomId(),
          name: analysis.name,
          status: analysis.status,
          rationale: analysis.rationale,
          sourceUrl,
          originalStatus: analysis.status,
          isOverride: false,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          // Include new fields if available (these may not be in the Ingredient type yet)
          ...(analysis.description && { description: analysis.description }),
          ...(analysis.edgeCases && { edgeCases: analysis.edgeCases }),
          ...(analysis.ewgScore !== undefined && { ewgScore: analysis.ewgScore }),
          ...(analysis.researchSources && { researchSources: analysis.researchSources }),
          ...(analysis.suggestedMatches && { suggestedMatches: analysis.suggestedMatches }),
        };
      });

      const overallStatus = deriveOverallStatus(ingredients.map(i => i.status));
      const summary = buildSummary(overallStatus, ingredients.length);

      results = { overallStatus, summary, ingredients };
      console.log(`✅ AI analysis complete for ${ingredients.length} ingredient(s)`);
    } else {
      // Fallback to keyword matching
      console.warn("⚠️  Using fallback keyword matching (no AI available)");
      results = buildVetResult(lines);
    }

    res.json(results);
  } catch (error) {
    console.error("❌ Error in vet-ingredients:", error);
    res.status(500).json({ 
      error: "Failed to analyze ingredients",
      details: error instanceof Error ? error.message : "Unknown error",
      fallback: "Try again or check API keys configuration"
    });
  }
});

// Admin cron observability — shows recent ingestion history
app.get("/api/admin/cron-status", requireAuth, async (_req, res) => {
  try {
    const storageInstance = getStorage();
    // All statuses: a draft is a successful ingest held for review (E4.10)
    const allProducts = await storageInstance.list({ includeUnpublished: true, limit: 2000 });
    const recentRuns = await storageInstance.recentIngestRuns(14);

    const now = new Date();
    const last7Days: Array<{ date: string; added: number; published: number; drafts: number }> = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date(now);
      d.setUTCDate(d.getUTCDate() - i);
      const dateStr = d.toISOString().slice(0, 10);
      const day = allProducts.filter((p) => p.createdAt?.slice(0, 10) === dateStr);
      const published = day.filter((p) => p.status === "published").length;
      last7Days.push({ date: dateStr, added: day.length, published, drafts: day.length - published });
    }

    const nextRunUTC = new Date(now);
    nextRunUTC.setUTCHours(9, 0, 0, 0);
    if (nextRunUTC <= now) nextRunUTC.setUTCDate(nextRunUTC.getUTCDate() + 1);

    // One unreadable part must not take the whole status page down
    const part = async <T>(fn: () => T | Promise<T>): Promise<T | { error: string }> => {
      try {
        return await fn();
      } catch (err) {
        console.warn("[cron-status] part unavailable:", err instanceof Error ? err.message : err);
        return { error: "unavailable" };
      }
    };

    res.json({
      total_products: allProducts.length,
      published: allProducts.filter((p) => p.status === "published").length,
      drafts: allProducts.filter((p) => p.status === "draft").length,
      last_7_days: last7Days,
      cron_schedule: "0 9 * * *",
      next_run_utc: nextRunUTC.toISOString(),
      // Every invocation with counts, outcome and per-product reasons
      recent_runs: recentRuns,
      // Ingest pipeline signals: each part fails on its own, never the response
      discovery_7d: await part(() =>
        aggregateDiscovery(
          (recentRuns as Array<{ job?: string; started_at?: string; detail?: { discovery?: DiscoverySummary } | null }>)
            .filter((r) => r.job === "daily-ingest" && !!r.started_at && now.getTime() - Date.parse(r.started_at) <= 7 * 86_400_000)
            .map((r) => ({ discovery: (r.detail && r.detail.discovery) || null }))
        )
      ),
      // Products parked by the daily run, and why (names are fine: admin only)
      queue: await part(async () => {
        const rows = await storageInstance.queueRows(200);
        return {
          ...queueStats(rows),
          maxAttempts: QUEUE_MAX_ATTEMPTS,
          items: rows
            .filter((r) => r.status !== "done")
            .slice(0, 25)
            .map((r) => {
              const n = decodeQueueNote(r.error_message);
              return {
                name: r.product_name,
                brand: r.brand,
                barcode: r.barcode,
                source: sourceOfQueueRow(r),
                status: r.status,
                attempts: n.attempts,
                reason: n.reason,
                progress: typeof n.done === "number" && typeof n.total === "number" ? n.done + "/" + n.total : null,
                lastError: n.msg ?? null,
                requestedAt: r.requested_at,
                processedAt: r.processed_at,
              };
            }),
        };
      }),
      cache_windows: cacheWindows(process.env),
    });
  } catch (error) {
    console.error("Error in /api/admin/cron-status:", error);
    res.status(500).json({ error: "Failed to fetch cron status" });
  }
});

// Cron routes — protected by CRON_SECRET, invoked by Vercel scheduler
// Pass getStorage as a lazy getter so cron routes only init storage on first request
app.use("/api/cron", buildCronRouter(aiVettingService, getStorage));
// Admin: re-run a stored product through the ingest parse → analyze → gate path
app.use("/api/admin", buildAdminReingestRouter(aiVettingService, getStorage));

const assetsDirectory = path.resolve(
  __dirname,
  "../attached_assets/generated_images",
);
app.use(
  "/generated_images",
  express.static(assetsDirectory, {
    maxAge: "7d",
  }),
);

const publicDir = path.resolve(__dirname, "../dist/public");
app.use(express.static(publicDir, { maxAge: "7d" }));

// Unmatched /api/* must be JSON 404, never the SPA shell. Without this guard
// the GET catch-all below answered 200 + index.html for any typo'd API path —
// the exact silent-failure mode that once hid a broken cron.
app.all(["/api", "/api/*"], (req, res) => {
  res.status(404).json({
    error: "Not found",
    path: req.path,
    method: req.method,
  });
});

app.get("*", (_req, res) => {
  const indexPath = path.join(publicDir, "index.html");
  res.sendFile(indexPath, (err) => {
    if (err) {
      // index.html missing from the bundle is a broken deploy — say so.
      // A 200 stub here once made a bad deploy look healthy.
      res.status(500).send("<!doctype html><title>FirstPledge</title><p>Application bundle missing — deployment is broken.</p>");
    }
  });
});

// Global error handler (must come after every route): client errors keep
// their 4xx status, anything else is a 500 that never carries the message
// outside development (middleware/errorHandler.ts)
app.use(apiErrorHandler);

// 404 handler for undefined routes
app.use((req: express.Request, res: express.Response) => {
  res.status(404).json({
    error: "Not found",
    path: req.path,
    method: req.method
  });
});

// Export app for Vercel serverless function
export default app;

// Once per cold start: key kinds and source names only, never a value or a
// length (shared/supabaseKeys.ts).
if (!process.env.VITEST) {
  console.log(describeSupabaseKeys() + "; node=" + process.version);
  const serverKeyKind = keyKind(supabaseServerKey());
  if (serverKeyKind === "publishable" || serverKeyKind === "legacy-anon") {
    console.error(
      "❌ The Supabase server key is a PUBLIC key: RLS hides every row from the server. " +
        "Set SUPABASE_SECRET_KEY (or legacy SUPABASE_SERVICE_ROLE_KEY) to a server key.",
    );
  }
}

// Only listen on port when running locally (not in Vercel environment)
if (process.env.VERCEL !== "1") {
  app.listen(PORT, () => {
    console.log(`✅ API server listening on http://localhost:${PORT}`);
  });
} else {
  console.log("✅ Running in Vercel serverless environment");
}

const bannedKeywords = [
  "phthalate",
  "paraben",
  "synthetic fragrance",
  "benzene",
  "formaldehyde",
];
const cautionKeywords = [
  "phenoxyethanol",
  "chloride",
  "sulfate",
  "titanium dioxide",
  "aluminum",
];

function classifyIngredient(name: string): SafetyStatus {
  const normalized = name.toLowerCase();
  if (bannedKeywords.some((keyword) => normalized.includes(keyword))) {
    return "banned";
  }

  if (cautionKeywords.some((keyword) => normalized.includes(keyword))) {
    return "caution";
  }

  return "safe";
}

function buildVetResult(lines: string[]): VetIngredientResult {
  const ingredients = lines.map((line) => {
    const status = classifyIngredient(line);
    return {
      id: cryptoRandomId(),
      name: line,
      status,
      rationale: buildRationale(line, status),
      sourceUrl: buildEwgSourceUrl(line, status),
      originalStatus: status,
      isOverride: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
  });

  const overallStatus = deriveOverallStatus(ingredients.map((item) => item.status));
  const summary = buildSummary(overallStatus, ingredients.length);

  return { overallStatus, summary, ingredients };
}

function deriveOverallStatus(statuses: SafetyStatus[]): SafetyStatus {
  if (statuses.includes("banned")) return "banned";
  if (statuses.includes("caution")) return "caution";
  return "safe";
}

function buildSummary(status: SafetyStatus, count: number): string {
  const prefix =
    status === "safe"
      ? "Overall assessment: Safe."
      : status === "caution"
        ? "Overall assessment: Needs caution."
        : "Overall assessment: Avoid use.";

  return `${prefix} ${count} ingredient${count === 1 ? "" : "s"} analyzed with automated vetting. Review individual rationales before publishing.`;
}

function buildRationale(name: string, status: SafetyStatus): string {
  switch (status) {
    case "safe":
      return `${name} is widely recognized as low-risk in topical consumer products.`;
    case "caution":
      return `${name} has mixed safety data. Consider concentration and product context before final approval.`;
    case "banned":
      return `${name} is flagged for exclusion due to regulatory or scientific concerns.`;
    default:
      return "No rationale available.";
  }
}

// buildSourceUrl function moved to server/utils/ewgUrlBuilder.ts
// This function is kept for backward compatibility but is no longer used
// Kept here temporarily in case of any direct references
function buildSourceUrl(status: SafetyStatus): string {
  switch (status) {
    case "safe":
      return "https://www.ewg.org/skindeep/";
    case "caution":
      return "https://www.ewg.org/skindeep/";
    case "banned":
      return "https://www.ewg.org/skindeep/";
    default:
      return "https://www.ewg.org/skindeep/";
  }
}

function cryptoRandomId(): string {
  return randomUUID();
}

