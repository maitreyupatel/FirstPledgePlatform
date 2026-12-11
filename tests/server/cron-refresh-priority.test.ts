/**
 * Weekly refresh: rows used by published products first, then drafts, never
 * rows no product uses; and every refresh is FORCED. Rows inside the 90-day
 * ingest reuse window would otherwise come back from the cache unchanged
 * while the run reports them as refreshed.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";
import { isRefreshForced } from "../../server/services/analysisContext";

const day = 86_400_000;
const stale = [
  { ingredient_name: "dimethicone", product_type: "cosmetic", last_analyzed_at: new Date(Date.now() - 140 * day).toISOString() },
  { ingredient_name: "guar gum", product_type: "food", last_analyzed_at: new Date(Date.now() - 100 * day).toISOString() },
  { ingredient_name: "sugar", product_type: "food", last_analyzed_at: new Date(Date.now() - 47 * day).toISOString() },
];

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

beforeEach(() => {
  Object.assign(process.env, {
    CRON_SECRET: "test-secret",
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "test-key",
    CRON_BUDGET_MS: "280000",
  });
  delete process.env.INGEST_REUSE_DAYS;
  delete process.env.INGREDIENT_REFRESH_DAYS;
});

function harness(references: () => Promise<unknown>, notWritten: string[] = []) {
  const forced: boolean[] = [];
  // The forced scope is read at call time. The call also carries the run's
  // PipelineRun as { run } (the AI pipeline PR), and the loop paces between calls.
  const ai = {
    analyzeIngredient: vi.fn(async (name: string, _type: string, opts?: { run?: any }) => {
      forced.push(isRefreshForced());
      // The real service counts a fresh analysis that wrote nothing in run.counts.notCached
      if (notWritten.indexOf(name) >= 0 && opts && opts.run) opts.run.counts.notCached += 1;
      return {};
    }),
    pace: vi.fn().mockResolvedValue(undefined),
  };
  const storage = {
    startIngestRun: vi.fn().mockResolvedValue("run-1"),
    finishIngestRun: vi.fn().mockResolvedValue(undefined),
    ingredientReferences: vi.fn(references),
  };
  const app = express();
  app.use("/api/cron", buildCronRouter(ai as any, (() => storage) as any));
  const run = () => request(app).get("/api/cron/refresh-stale-ingredients").set("Authorization", "Bearer test-secret").timeout(5000);
  return { ai, storage, forced, run };
}

describe("GET /api/cron/refresh-stale-ingredients: priority and force", () => {
  it("renews published-product rows first, drafts next, never unreferenced rows; always forced", async () => {
    const { ai, storage, forced, run } = harness(async () => [
      { name: "Sugar", productType: "food", published: true },
      { name: "Guar Gum", productType: "food", published: false },
    ]);
    const res = await run();

    expect(res.status).toBe(200);
    expect(ai.analyzeIngredient.mock.calls.map((c) => [c[0], c[1]])).toEqual([
      ["sugar", "food"],
      ["guar gum", "food"],
    ]);
    expect(forced).toEqual([true, true]);
    // every refresh shares one PipelineRun, and is paced from the second on
    expect(ai.analyzeIngredient.mock.calls.every((c) => !!c[2] && !!c[2].run)).toBe(true);
    expect(ai.pace).toHaveBeenCalledTimes(1);
    expect(storage.finishIngestRun).toHaveBeenCalledWith(
      "run-1",
      "ok",
      { refreshed: 2, failed: 0 },
      expect.objectContaining({
        plan: expect.objectContaining({ mode: "priority", due: { published: 1, draft: 1, unreferenced: 1 }, reuseDays: 90, refreshDays: 30 }),
      })
    );
  });

  it("a refresh that resolved without writing is reported failed, not refreshed", async () => {
    const { storage, run } = harness(
      async () => [
        { name: "Sugar", productType: "food", published: true },
        { name: "Guar Gum", productType: "food", published: false },
      ],
      ["sugar"]
    );
    const res = await run();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ refreshed: 1, failed: 1 });
    expect(storage.finishIngestRun).toHaveBeenCalledWith(
      "run-1",
      "partial",
      { refreshed: 1, failed: 1 },
      expect.objectContaining({ refreshed: ["guar gum (food)"], failed: ["sugar"] })
    );
  });

  it("when the references cannot be read it falls back to oldest first, and still forces", async () => {
    const { ai, storage, forced, run } = harness(async () => {
      throw new Error("db unreachable");
    });
    const res = await run();

    expect(res.status).toBe(200);
    expect(ai.analyzeIngredient.mock.calls.map((c) => c[0])).toEqual(["dimethicone", "guar gum", "sugar"]);
    expect(forced).toEqual([true, true, true]);
    expect(storage.finishIngestRun).toHaveBeenCalledWith("run-1", "ok", { refreshed: 3, failed: 0 }, expect.objectContaining({ plan: expect.objectContaining({ mode: "oldest_first" }) }));
  });

  it("INGREDIENT_REFRESH_DAYS and INGEST_REUSE_DAYS are reported in the plan", async () => {
    process.env.INGREDIENT_REFRESH_DAYS = "21";
    process.env.INGEST_REUSE_DAYS = "60";
    const { storage, run } = harness(async () => []);
    await run();
    expect(storage.finishIngestRun).toHaveBeenCalledWith(
      "run-1",
      "ok",
      {},
      expect.objectContaining({ plan: expect.objectContaining({ reuseDays: 60, refreshDays: 21 }) })
    );
  });
});
