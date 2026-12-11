/**
 * GET /api/admin/cron-status: the ingest pipeline signals an operator reads.
 * discovery_7d (what the searches answered), queue (what is parked and why)
 * and cache_windows (the two analysis-cache windows). Each part fails on its
 * own: an unreadable queue must not take the whole response down.
 * Also: the admin "refresh" endpoint forces the re-analysis.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import request from "supertest";
import { encodeQueueNote } from "../../server/services/ingestQueue";

const DAY = 86_400_000;

const state: {
  runs: unknown[];
  queue: unknown[];
  queueThrows: boolean;
  runsCalls: unknown[][];
  calls: unknown[][];
  forced: boolean[];
} = { runs: [], queue: [], queueThrows: false, runsCalls: [], calls: [], forced: [] };

// server/index.ts calls dotenv.config() on this base, and a developer .env
// points at PRODUCTION: a test must never load it (the trust-ui-monitoring
// branch guards the source itself; mocking keeps this file safe on either base).
vi.mock("dotenv", () => ({ default: { config: () => ({}) }, config: () => ({}) }));
vi.mock("../../server/middleware/auth", () => ({
  requireAuth: (_req: unknown, _res: unknown, next: () => void) => next(),
  optionalAuth: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../server/storage/supabaseStorage.js", () => ({
  SupabaseStorage: class {
    async list() {
      return [];
    }
    async recentIngestRuns(...args: unknown[]) {
      state.runsCalls.push(args);
      return state.runs;
    }
    async queueRows() {
      if (state.queueThrows) throw new Error("relation product_queue unavailable");
      return state.queue;
    }
  },
}));
vi.mock("../../server/services/aiVettingService.js", () => ({
  AIVettingService: class {
    async analyzeIngredient(name: string, type: string) {
      // The forced scope is read at call time. vi.resetModules() gives the
      // server its own copy of analysisContext, so load the copy it uses.
      const { isRefreshForced } = await import("../../server/services/analysisContext");
      state.calls.push([name, type]);
      state.forced.push(isRefreshForced());
      return { name, status: "safe" };
    }
  },
}));
vi.mock("../../server/services/citationService.js", () => ({ CitationService: class {} }));

async function loadApp() {
  process.env.NODE_ENV = "production";
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "service-key";
  vi.resetModules();
  const { default: app } = await import("../../server/index.js");
  return app;
}

async function status() {
  return request(await loadApp()).get("/api/admin/cron-status");
}

const throttledDiscovery = {
  records: 3,
  auth: "anonymous",
  requests: 2,
  byOutcome: { throttled: 1, ok: 1 },
  statuses: { "503": 1, "200": 1 },
  failedSlots: 1,
  fallbackUsed: true,
  calls: [],
  slots: [
    { label: "food:en:snacks:p1", via: "off", outcome: "throttled", reason: "anon_search_wall", eligible: 0, gated: {}, readsUsed: 0, readsFailed: 0 },
  ],
};

function run(daysAgo: number, job: string, detail: unknown) {
  return { id: "r" + daysAgo + job, job, started_at: new Date(Date.now() - daysAgo * DAY).toISOString(), outcome: "ok", detail };
}

function qrow(id: string, status: string, over: Record<string, unknown> = {}) {
  return {
    id,
    product_name: "Product " + id,
    brand: "Brand",
    barcode: "890000000000" + id,
    image_url: null,
    ingredients_text: "Salt, Sugar",
    source: "cron_auto",
    status,
    off_product_id: "food:890000000000" + id,
    error_message: encodeQueueNote({ v: 1, attempts: 1, reason: "analysis_deadline", at: "t", done: 16, total: 22 }),
    requested_at: "2026-12-01T09:00:00.000Z",
    processed_at: "2026-12-02T09:00:00.000Z",
    ...over,
  };
}

beforeEach(() => {
  state.runs = [];
  state.queue = [];
  state.queueThrows = false;
  state.runsCalls = [];
  state.calls = [];
  state.forced = [];
  delete process.env.INGEST_REUSE_DAYS;
  delete process.env.INGREDIENT_REFRESH_DAYS;
  delete process.env.GROQ_API_KEY;
});

describe("GET /api/admin/cron-status: pipeline signals", () => {
  it("aggregates the daily runs of the last 7 days: other jobs and older runs do not count", async () => {
    state.runs = [
      run(1, "daily-ingest", { discovery: throttledDiscovery }),
      run(2, "daily-ingest", null), // a run with no discovery detail (queue-only, or older)
      run(3, "refresh-stale-ingredients", { discovery: throttledDiscovery }), // not a daily run
      run(10, "daily-ingest", { discovery: throttledDiscovery }), // outside the window
    ];
    const res = await status();
    expect(res.status).toBe(200);
    expect(res.body.discovery_7d).toMatchObject({
      runs: 2,
      runsWithDiscovery: 1,
      searches: 2,
      failedSlots: 1,
      searchFailedRuns: 1,
      throttledRuns: 1,
      fallbackRuns: 1,
      statuses: { "503": 1, "200": 1 },
      failReasons: { anon_search_wall: 1 },
    });
    // the same fetch feeds recent_runs: one read, passed through unchanged
    expect(res.body.recent_runs).toHaveLength(4);
    expect(state.runsCalls).toEqual([[14]]);
  });

  it("shows what is parked: counts by status, the cap, and the open rows with their progress", async () => {
    state.queue = [
      qrow("1", "pending"),
      qrow("2", "processing"),
      qrow("3", "failed", { error_message: encodeQueueNote({ v: 1, attempts: 4, reason: "attempts_exhausted", at: "t", msg: "gave up after 4 attempts (last: analysis_deadline)" }) }),
      qrow("4", "done"),
    ];
    const res = await status();
    expect(res.body.queue).toMatchObject({ pending: 1, processing: 1, failed: 1, done: 1, maxAttempts: 4 });
    const items = res.body.queue.items as Array<Record<string, unknown>>;
    expect(items.map((i) => i.status).sort()).toEqual(["failed", "pending", "processing"]); // done rows are not listed
    expect(items.find((i) => i.status === "pending")).toMatchObject({
      name: "Product 1",
      source: "food",
      attempts: 1,
      reason: "analysis_deadline",
      progress: "16/22",
      lastError: null,
    });
    expect(items.find((i) => i.status === "failed")).toMatchObject({ attempts: 4, reason: "attempts_exhausted", progress: null, lastError: expect.stringMatching(/gave up after 4 attempts/) });
  });

  it("an unreadable queue is reported as such and does not fail the response", async () => {
    state.queueThrows = true;
    const res = await status();
    expect(res.status).toBe(200);
    expect(res.body.queue).toEqual({ error: "unavailable" });
    expect(res.body).toHaveProperty("discovery_7d");
    expect(res.body).toHaveProperty("cache_windows");
  });

  it("a run whose discovery detail is malformed makes only discovery_7d unavailable", async () => {
    state.runs = [run(1, "daily-ingest", { discovery: { records: 3 } })];
    state.queue = [qrow("1", "pending")];
    const res = await status();
    expect(res.status).toBe(200);
    expect(res.body.discovery_7d).toEqual({ error: "unavailable" });
    expect(res.body.queue).toMatchObject({ pending: 1 });
    expect(res.body.recent_runs).toHaveLength(1);
  });

  it("reports both analysis-cache windows, defaults and overrides", async () => {
    expect((await status()).body.cache_windows).toEqual({ reuseDays: 90, refreshDays: 30 });
    process.env.INGEST_REUSE_DAYS = "60";
    process.env.INGREDIENT_REFRESH_DAYS = "21";
    expect((await status()).body.cache_windows).toEqual({ reuseDays: 60, refreshDays: 21 });
    process.env.INGREDIENT_REFRESH_DAYS = "30d"; // malformed: the default, not NaN
    expect((await status()).body.cache_windows).toEqual({ reuseDays: 60, refreshDays: 30 });
  });

  it("keeps the existing fields", async () => {
    const res = await status();
    expect(res.body).toMatchObject({ total_products: 0, published: 0, drafts: 0, cron_schedule: "0 9 * * *" });
    expect(res.body.last_7_days).toHaveLength(7);
  });
});

describe("POST /api/admin/ingredient-analyses/:name/refresh: forced", () => {
  async function refresh(name: string, query = "") {
    process.env.AI_PROVIDER = "groq";
    process.env.GROQ_API_KEY = "test-key"; // a placeholder: the service is mocked
    return request(await loadApp()).post("/api/admin/ingredient-analyses/" + name + "/refresh" + query);
  }

  it("re-analyses inside the forced scope, so a row inside the ingest reuse window is not served from the cache", async () => {
    const res = await refresh("sugar", "?productType=food");
    expect(res.status).toBe(200);
    expect(state.calls).toEqual([["sugar", "food"]]);
    expect(state.forced).toEqual([true]);
  });

  it("keeps the cosmetic default and still rejects an invalid product type before any analysis", async () => {
    expect((await refresh("glycerin")).status).toBe(200);
    expect(state.calls).toEqual([["glycerin", "cosmetic"]]);
    expect(state.forced).toEqual([true]);

    state.calls = [];
    expect((await refresh("sugar", "?productType=banana")).status).toBe(400);
    expect(state.calls).toEqual([]);
  });
});
