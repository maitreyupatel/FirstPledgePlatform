/**
 * daily-ingest vs failing discovery. A run that created nothing because its
 * searches went unanswered used to be recorded as no_candidates (a dry day);
 * it must be an error, with the evidence in ingest_runs.detail. The service is
 * mocked as a class, the way cron-dedup-failclosed.test.ts does it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import request from "supertest";
import type { DiscoveryRecord } from "../../server/services/offHttp";

const state: { script: (args: any[]) => Promise<unknown[]>; calls: any[][] } = {
  script: async () => [],
  calls: [],
};

vi.mock("../../server/services/openFoodFactsService", () => ({
  OpenFoodFactsService: class {
    async fetchDailyProducts(...args: any[]) {
      state.calls.push(args);
      return state.script(args);
    }
  },
}));

import { buildCronRouter } from "../../server/routes/cron";

const auth: DiscoveryRecord = { type: "auth", state: "anonymous" };
const throttledRequest: DiscoveryRecord = {
  type: "request", host: "off", kind: "search", label: "food:en:snacks:p1", attempt: 1, status: 503, ms: 800, outcome: "throttled", reason: "anon_search_wall",
};
const throttledSlot: DiscoveryRecord = {
  type: "slot", label: "food:en:snacks:p1", via: "off", outcome: "throttled", reason: "anon_search_wall", eligible: 0, gated: {}, readsUsed: 0, readsFailed: 0,
};
const emptySlot = (label: string): DiscoveryRecord => ({
  type: "slot", label: label, via: "off", outcome: "empty", reason: "no_matches", eligible: 0, gated: {}, readsUsed: 0, readsFailed: 0,
});
const okSlot: DiscoveryRecord = {
  type: "slot", label: "food:en:beverages:p1", via: "off", outcome: "ok", reason: "results", eligible: 1, gated: {}, readsUsed: 0, readsFailed: 0,
};
const alpha = { name: "Alpha Namkeen", brand: "Alpha", barcode: "8900000000001", ingredientsText: "Salt, Sugar", source: "food", imageUrl: "" };

function harness(storageExtra: Record<string, unknown> = {}) {
  process.env.CRON_SECRET = "test-secret";
  const storage: Record<string, any> = {
    startIngestRun: vi.fn().mockResolvedValue(null),
    finishIngestRun: vi.fn().mockResolvedValue(undefined),
    recentIngestRuns: vi.fn().mockResolvedValue([]),
    hasBarcode: vi.fn().mockResolvedValue(false),
    findByNameAndBrand: vi.fn().mockResolvedValue(null),
    hasSimilarProduct: vi.fn().mockResolvedValue(false),
    create: vi.fn(async (p: any) => ({ ...p, id: "new", overallStatus: "safe" })),
    ...storageExtra,
  };
  const ai = {
    analyzeIngredients: vi.fn(async (names: string[]) => names.map((name) => ({ name, status: "safe", rationale: "r", sourceUrl: "https://x", confidence: 0.9 }))),
  };
  const app = express();
  app.use("/api/cron", buildCronRouter(ai as any, (() => storage) as any));
  const run = () => request(app).get("/api/cron/daily-ingest").set("Authorization", "Bearer test-secret").timeout(5000);
  return { storage, ai, run };
}

beforeEach(() => {
  state.calls = [];
  state.script = async () => [];
});
afterEach(() => {
  delete process.env.CRON_BUDGET_MS;
  delete process.env.CRON_PRODUCTS_PER_DAY;
});

describe("daily-ingest discovery telemetry", () => {
  it("throttled searches and nothing found: 502 and an error run with the evidence, never no_candidates", async () => {
    state.script = async (args) => {
      const onRecord = args[2] as (r: DiscoveryRecord) => void;
      onRecord(auth);
      onRecord(throttledRequest);
      onRecord(throttledSlot);
      return [];
    };
    const { storage, run } = harness();
    const res = await run();
    expect(res.status).toBe(502);
    expect(storage.finishIngestRun).toHaveBeenCalledTimes(1);
    expect(storage.finishIngestRun).toHaveBeenCalledWith(
      null,
      "error",
      {},
      expect.objectContaining({
        error: expect.stringMatching(/supply unknown, not exhausted/),
        discovery: expect.objectContaining({ failedSlots: 1, statuses: { "503": 1 } }),
        summary: expect.objectContaining({ v: 1, searchFailed: true, throttled: true, statuses: { "503": 1 } }),
        skipLabels: [],
      })
    );
  });

  it("every search answered and empty: 200 and no_candidates with the discovery detail", async () => {
    state.script = async (args) => {
      const onRecord = args[2] as (r: DiscoveryRecord) => void;
      onRecord(auth);
      onRecord(emptySlot("food:en:snacks:p1"));
      return [];
    };
    const { storage, run } = harness();
    const res = await run();
    expect(res.status).toBe(200);
    expect(res.body.ingested).toBe(0);
    expect(storage.finishIngestRun).toHaveBeenCalledWith(
      null,
      "no_candidates",
      {},
      expect.objectContaining({ discovery: expect.objectContaining({ failedSlots: 0, records: 2 }), summary: expect.objectContaining({ searchFailed: false }) })
    );
  });

  it("a legacy discovery that never calls onRecord keeps the exact old no_candidates call", async () => {
    const { storage, run } = harness();
    const res = await run();
    expect(res.status).toBe(200);
    expect(storage.finishIngestRun).toHaveBeenCalledWith(null, "no_candidates");
  });

  it("a discovery that throws is an error run with a 502 that names it", async () => {
    state.script = async () => {
      throw new Error("OFF unreachable");
    };
    const { storage, run } = harness();
    const res = await run();
    expect(res.status).toBe(502);
    expect(res.body.error).toBe("Failed to fetch from Open Food Facts");
    expect(storage.finishIngestRun).toHaveBeenCalledWith(null, "error", {}, expect.objectContaining({ error: expect.stringMatching(/discovery failed: .*OFF unreachable/) }));
  });

  it("a discovery that sent no search (only the auth record) is an error, not a dry day", async () => {
    state.script = async (args) => {
      (args[2] as (r: DiscoveryRecord) => void)(auth);
      return [];
    };
    const { storage, run } = harness();
    const res = await run();
    expect(res.status).toBe(502);
    expect(storage.finishIngestRun).toHaveBeenCalledWith(null, "error", {}, expect.objectContaining({ error: expect.stringMatching(/no search sent/) }));
  });

  it("a productive run whose searches partly failed stays ok and records the failure in the summary", async () => {
    state.script = async (args) => {
      const onRecord = args[2] as (r: DiscoveryRecord) => void;
      onRecord(auth);
      onRecord(throttledRequest);
      onRecord(throttledSlot);
      onRecord(okSlot);
      return [alpha];
    };
    const { storage, run } = harness();
    const res = await run();
    expect(res.status).toBe(200);
    expect(res.body.ingested).toBe(1);
    expect(storage.finishIngestRun).toHaveBeenCalledWith(
      null,
      "ok",
      expect.objectContaining({ productsCreated: 1 }),
      expect.objectContaining({ summary: expect.objectContaining({ searchFailed: true, candidates: 1 }), discovery: expect.objectContaining({ failedSlots: 1 }) })
    );
  });

  it("candidates found but nothing created while searches failed is an error, not ok", async () => {
    state.script = async (args) => {
      const onRecord = args[2] as (r: DiscoveryRecord) => void;
      onRecord(auth);
      onRecord(throttledRequest);
      onRecord(throttledSlot);
      return [alpha];
    };
    const { storage, run } = harness({ findByNameAndBrand: vi.fn().mockResolvedValue({ id: "existing" }) });
    await run();
    expect(storage.create).not.toHaveBeenCalled();
    expect(storage.finishIngestRun).toHaveBeenCalledWith(
      null,
      "error",
      expect.objectContaining({ productsCreated: 0, skipped: 1 }),
      expect.objectContaining({ error: expect.stringMatching(/nothing created/) })
    );
  });
});

describe("daily-ingest discovery limits", () => {
  it("passes a discovery deadline that never exceeds 60 s: 15 s for the default 50 s budget", async () => {
    const { run } = harness();
    const before = Date.now();
    await run();
    const limits = state.calls[0][3] as { deadlineAt: number };
    expect(limits.deadlineAt).toBeGreaterThanOrEqual(before + 15_000);
    expect(limits.deadlineAt).toBeLessThanOrEqual(Date.now() + 15_000);
  });

  it("is budget/5 for the production budget: 56 s, under the 60 s cap", async () => {
    process.env.CRON_BUDGET_MS = "280000";
    const { run } = harness();
    const before = Date.now();
    await run();
    const limits = state.calls[0][3] as { deadlineAt: number };
    expect(limits.deadlineAt).toBeGreaterThanOrEqual(before + 56_000);
    expect(limits.deadlineAt).toBeLessThanOrEqual(Date.now() + 56_000);
    expect(limits.deadlineAt).toBeLessThanOrEqual(Date.now() + 60_000);
  });

  it("skips a slot that was dry in its last two runs, and records the list", async () => {
    const dryRun = (daysAgo: number) => ({
      job: "daily-ingest",
      started_at: new Date(Date.now() - daysAgo * 86_400_000).toISOString(),
      detail: { discovery: { slots: [{ label: "food:en:fermented-foods:p1", outcome: "ok", eligible: 0 }] } },
    });
    // One record, so the run is stored with its detail (a discovery that emits none keeps the legacy 2-argument record)
    state.script = async (args) => {
      (args[2] as (r: DiscoveryRecord) => void)(auth);
      return [];
    };
    const { storage, run } = harness({ recentIngestRuns: vi.fn().mockResolvedValue([dryRun(1), dryRun(2)]) });
    await run();
    expect(storage.recentIngestRuns).toHaveBeenCalledWith(40);
    expect((state.calls[0][3] as { skipLabels: string[] }).skipLabels).toEqual(["food:en:fermented-foods:p1"]);
    // ... and the run record carries the same list
    const finishCalls = storage.finishIngestRun.mock.calls;
    expect(finishCalls[finishCalls.length - 1][3]).toMatchObject({ skipLabels: ["food:en:fermented-foods:p1"] });
  });

  it("a storage that cannot list recent runs only means no skip list", async () => {
    const { run } = harness({ recentIngestRuns: vi.fn().mockRejectedValue(new Error("db down")) });
    const res = await run();
    expect(res.status).toBe(200);
    expect((state.calls[0][3] as { skipLabels: string[] }).skipLabels).toEqual([]);
  });

  it("hands the duplicate check and the telemetry sink to the service", async () => {
    const { run } = harness();
    await run();
    expect(state.calls[0][0]).toBe(1); // CRON_PRODUCTS_PER_DAY default
    expect(typeof state.calls[0][1]).toBe("function");
    expect(typeof state.calls[0][2]).toBe("function");
  });
});
