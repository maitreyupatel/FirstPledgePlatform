/**
 * Per-run pipeline telemetry in the cron routes (AI pipeline design, PR-A B6).
 *
 * Both jobs build one PipelineRun, hand it to the vetting service and store
 * its JSON under ingest_runs.detail.pipeline (detail is JSONB, no migration).
 * A run the service has stopped (rate limit, 401/403, every model gone) ends
 * the job's loop at once instead of burning the rest of the budget, and the
 * weekly refresh, which used to fire its analyses back to back, now paces them.
 *
 * The vetting service is a fake here (no network); only the routes are real.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import request from "supertest";

const offProducts = [
  { name: "Alpha Namkeen", brand: "Alpha", barcode: "8900000000001", ingredientsText: "Salt, Sugar", source: "food", imageUrl: "" },
  { name: "Beta Namkeen", brand: "Beta", barcode: "8900000000002", ingredientsText: "Salt, Sugar, Oil", source: "food", imageUrl: "" },
];
let offDelayMs = 0;

vi.mock("../../server/services/openFoodFactsService", () => ({
  OpenFoodFactsService: class {
    async fetchDailyProducts() {
      if (offDelayMs > 0) await new Promise((r) => setTimeout(r, offDelayMs));
      return offProducts;
    }
  },
}));

type Row = { ingredient_name: string; product_type: string };
let stale: Row[] = [];

vi.mock("@supabase/supabase-js", () => {
  const query = {
    select: () => query,
    lt: () => query,
    order: () => query,
    range: async (from: number, to: number) => ({ data: stale.slice(from, to + 1), error: null }),
  };
  return { createClient: () => ({ from: () => query }) };
});

import { buildCronRouter } from "../../server/routes/cron";
import { PipelineRun } from "../../server/services/pipelineRun";
import { AIVettingService } from "../../server/services/aiVettingService";

const verdicts = (names: unknown) =>
  (names as string[]).map((name) => ({ name, status: "safe", rationale: "r", sourceUrl: "https://x", confidence: 0.9 }));

function makeStorage() {
  return {
    startIngestRun: vi.fn().mockResolvedValue("run-1"),
    finishIngestRun: vi.fn().mockResolvedValue(undefined),
    findByNameAndBrand: vi.fn().mockResolvedValue(null),
    create: vi.fn(async (p: any) => ({ ...p, id: "new", overallStatus: "safe" })),
  };
}

/** The detail argument of the last finishIngestRun(id, outcome, counts, detail). */
function detailOf(storage: ReturnType<typeof makeStorage>): any {
  const calls = storage.finishIngestRun.mock.calls;
  return calls[calls.length - 1][3];
}

function dailyHarness(analyze: (...a: any[]) => Promise<unknown>) {
  const storage = makeStorage();
  const ai = { analyzeIngredients: vi.fn(analyze) };
  const app = express();
  app.use("/api/cron", buildCronRouter(ai as any, (() => storage) as any));
  const run = () => request(app).get("/api/cron/daily-ingest").set("Authorization", "Bearer test-secret").timeout(5000);
  return { storage, ai, run };
}

function refreshHarness(analyze: (...a: any[]) => Promise<unknown>) {
  const storage = makeStorage();
  const ai = { analyzeIngredient: vi.fn(analyze), pace: vi.fn().mockResolvedValue(undefined) };
  const app = express();
  app.use("/api/cron", buildCronRouter(ai as any, (() => storage) as any));
  const run = () =>
    request(app).get("/api/cron/refresh-stale-ingredients").set("Authorization", "Bearer test-secret").timeout(5000);
  return { storage, ai, run };
}

beforeEach(() => {
  Object.assign(process.env, {
    CRON_SECRET: "test-secret",
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "test-key",
  });
  offDelayMs = 0;
  stale = [];
});
afterEach(() => {
  delete process.env.CRON_BUDGET_MS;
});

describe("daily-ingest — pipeline telemetry", () => {
  it("hands ONE PipelineRun to every analysis and stores its JSON under detail.pipeline", async () => {
    const seen: unknown[] = [];
    const { storage, run } = dailyHarness(async (names: unknown, _type: unknown, opts: any) => {
      seen.push(opts.run);
      opts.run.counts.fresh += (names as string[]).length; // what the real service does per fresh analysis
      expect(opts.deadlineAt).toEqual(expect.any(Number)); // the deadline options are unchanged
      expect(opts.reserveMs).toEqual(expect.any(Number));
      return verdicts(names);
    });
    const res = await run();
    expect(res.status).toBe(200);

    expect(seen).toHaveLength(2);
    expect(seen[0]).toBeInstanceOf(PipelineRun);
    expect(seen[1]).toBe(seen[0]); // one run per job, not one per product

    const detail = detailOf(storage);
    expect(detail.pipeline.version).toBe(1);
    expect(detail.pipeline.job).toBe("daily-ingest");
    expect(detail.pipeline.stoppedBy).toBeNull();
    expect(detail.pipeline.counts.fresh).toBe(5); // 2 + 3 ingredients, the same object the service wrote to
    // the existing detail keys are still there
    expect(detail.results).toHaveLength(2);
    expect(detail.elapsed_s).toEqual(expect.any(Number));
  });

  it("a stopRun failure ends the loop: the next product is never started and the run is recorded", async () => {
    const stopRun = Object.assign(new Error("AI provider gave no verdict (rate_limit)"), { provider: true, stopRun: true });
    const { ai, storage, run } = dailyHarness(async () => {
      throw stopRun;
    });
    const res = await run();
    expect(res.status).toBe(200);
    expect(ai.analyzeIngredients).toHaveBeenCalledTimes(1); // product 2 would only hit the same stopped provider
    expect(storage.create).not.toHaveBeenCalled();

    const detail = detailOf(storage);
    expect(detail.pipeline.version).toBe(1);
    expect(detail.results).toHaveLength(1);
    expect(detail.results[0].status).toBe("error");
    expect(storage.finishIngestRun.mock.calls[0][1]).toBe("error"); // outcome rule unchanged
  });

  it("a deadline error records stoppedBy 'deadline'", async () => {
    const deadline = Object.assign(new Error("Analysis deadline exceeded after 1/2 ingredients"), { deadline: true });
    const { ai, storage, run } = dailyHarness(async () => {
      throw deadline;
    });
    await run();
    expect(ai.analyzeIngredients).toHaveBeenCalledTimes(1);
    expect(detailOf(storage).pipeline.stoppedBy).toBe("deadline");
  });

  it("an exhausted budget records stoppedBy 'deadline' and starts no analysis", async () => {
    process.env.CRON_BUDGET_MS = "5";
    offDelayMs = 40; // the budget clock starts before the OFF fetch, so it is spent by the first loop pass
    const { ai, storage, run } = dailyHarness(async (names: unknown) => verdicts(names));
    const res = await run();
    expect(res.status).toBe(200);
    expect(ai.analyzeIngredients).not.toHaveBeenCalled();
    expect(detailOf(storage).pipeline.stoppedBy).toBe("deadline");
  });

  it("an ordinary per-product failure moves on and leaves the run unstopped", async () => {
    const { ai, storage, run } = dailyHarness(async (names: unknown) => {
      if ((names as string[]).length === 2) throw new Error("Groq 500");
      return verdicts(names);
    });
    await run();
    expect(ai.analyzeIngredients).toHaveBeenCalledTimes(2);
    expect(storage.create).toHaveBeenCalledTimes(1);
    expect(detailOf(storage).pipeline.stoppedBy).toBeNull();
  });
});

describe("refresh-stale-ingredients — pacing and pipeline telemetry", () => {
  const threeRows = (): Row[] => [
    { ingredient_name: "glycerin", product_type: "cosmetic" },
    { ingredient_name: "retinol", product_type: "cosmetic" },
    { ingredient_name: "niacinamide", product_type: "cosmetic" },
  ];

  beforeEach(() => {
    process.env.CRON_BUDGET_MS = "280000"; // production value: fetchLimit 11
    stale = threeRows();
  });

  it("paces between refreshes (never before the first) and passes the run to every analysis", async () => {
    const { ai, storage, run } = refreshHarness(async () => ({}));
    const res = await run();
    expect(res.status).toBe(200);
    expect(res.body.refreshed).toBe(3);

    expect(ai.pace).toHaveBeenCalledTimes(2); // before rows 2 and 3
    expect(ai.analyzeIngredient).toHaveBeenCalledTimes(3);
    const runs = ai.analyzeIngredient.mock.calls.map((c: any[]) => c[2]?.run);
    expect(runs[0]).toBeInstanceOf(PipelineRun);
    expect(runs[1]).toBe(runs[0]);
    expect(runs[2]).toBe(runs[0]);
    expect(ai.analyzeIngredient.mock.calls[0].slice(0, 2)).toEqual(["glycerin", "cosmetic"]);

    const detail = detailOf(storage);
    expect(detail.pipeline.version).toBe(1);
    expect(detail.pipeline.job).toBe("refresh-stale-ingredients");
    expect(detail.pipeline.stoppedBy).toBeNull();
    expect(detail.refreshed).toHaveLength(3);
    expect(detail.failed).toEqual([]);
  });

  it("a stopRun failure on row 2 leaves row 3 untouched and still records the run", async () => {
    const stopRun = Object.assign(new Error("AI provider gave no verdict (provider_auth)"), { provider: true, stopRun: true });
    const { ai, storage, run } = refreshHarness(async (name: unknown) => {
      if (name === "retinol") throw stopRun;
      return {};
    });
    const res = await run();
    expect(res.status).toBe(200);
    expect(ai.analyzeIngredient.mock.calls.map((c: any[]) => c[0])).toEqual(["glycerin", "retinol"]);
    expect(ai.pace).toHaveBeenCalledTimes(1); // no pause after the run is known dead

    const detail = detailOf(storage);
    expect(detail.pipeline.version).toBe(1);
    expect(detail.refreshed).toEqual(["glycerin (cosmetic)"]);
    expect(detail.failed).toEqual(["retinol"]);
  });

  it("an ordinary failure on row 2 is recorded and row 3 still runs", async () => {
    const { ai, storage, run } = refreshHarness(async (name: unknown) => {
      if (name === "retinol") throw new Error("Groq 500");
      return {};
    });
    await run();
    expect(ai.analyzeIngredient).toHaveBeenCalledTimes(3);
    expect(detailOf(storage).failed).toEqual(["retinol"]);
  });

  it("stops at once when the service stopped the run without throwing (an authoritative fallback was served)", async () => {
    const { ai, storage, run } = refreshHarness(async (name: unknown, _type: unknown, opts: any) => {
      if (name === "glycerin") opts.run.stop("rate_limit"); // recorded by the service; the call itself still returned
      return {};
    });
    await run();
    expect(ai.analyzeIngredient).toHaveBeenCalledTimes(1);
    expect(ai.pace).not.toHaveBeenCalled();
    expect(detailOf(storage).pipeline.stoppedBy).toBe("rate_limit");
  });
});

describe("AIVettingService.pace (the refresh cron's pacing pause)", () => {
  afterEach(() => {
    vi.useRealTimers();
    delete process.env.AI_CALL_DELAY_MS;
  });

  const service = () => new AIVettingService("groq", undefined, undefined, undefined, false);

  it("waits exactly one AI_CALL_DELAY_MS pause", async () => {
    vi.useFakeTimers();
    process.env.AI_CALL_DELAY_MS = "7000";
    const svc = service();
    let done = false;
    const paused = svc.pace().then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(6_999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await paused;
    expect(done).toBe(true);
  });

  it("does not wait at all when pacing is switched off (AI_CALL_DELAY_MS=0)", async () => {
    vi.useFakeTimers(); // a sleep(0) would never fire here and the test would time out
    process.env.AI_CALL_DELAY_MS = "0";
    await service().pace();
  });
});
