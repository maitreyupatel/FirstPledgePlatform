/**
 * The ingest reuse window vs the weekly refresh window, and forced refresh.
 *
 * A cached analysis is REUSED by an ingest while it is younger than
 * INGEST_REUSE_DAYS (default 90). INGREDIENT_REFRESH_DAYS (default 30) only
 * marks rows as due for the weekly refresh. These tests go through the real
 * AIVettingService and the real IngredientAnalysisService (as aiVettingService
 * builds it: with INGREDIENT_REFRESH_DAYS as its constructor argument) over a
 * fake Supabase client, so a regression in the wiring shows up here and not
 * only in a direct unit test.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const db: { rows: Record<string, any>; upserts: any[] } = { rows: {}, upserts: [] };

vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    from: () => {
      const f: Record<string, string> = {};
      let inNames: string[] = [];
      const q: any = {
        select: () => q,
        eq: (column: string, value: string) => {
          f[column] = value;
          return q;
        },
        in: (_column: string, values: string[]) => {
          inNames = values;
          return q;
        },
        // `await query` (the batch lookup) resolves with every matching row
        then: (resolve: (v: unknown) => void) =>
          resolve({
            data: Object.keys(db.rows)
              .map((k) => db.rows[k])
              .filter((r) => inNames.indexOf(r.ingredient_name) >= 0 && r.product_type === f.product_type),
            error: null,
          }),
        single: async () => {
          const row = db.rows[f.ingredient_name + "|" + f.product_type];
          return row ? { data: row, error: null } : { data: null, error: { message: "no rows" } };
        },
        maybeSingle: async () => ({ data: db.rows[f.ingredient_name + "|" + f.product_type] ?? null, error: null }),
        upsert: async (row: any) => {
          db.upserts.push(row);
          db.rows[row.ingredient_name + "|" + row.product_type] = { ...row, updated_at: row.last_analyzed_at };
          return { error: null };
        },
      };
      return q;
    },
  }),
}));

import { AIVettingService, type IngredientAnalysis } from "../../server/services/aiVettingService";
import { IngredientAnalysisService } from "../../server/services/ingredientAnalysisService";
import { withForcedRefresh, isRefreshForced } from "../../server/services/analysisContext";

const day = 86_400_000;
const ENV_KEYS = ["INGEST_REUSE_DAYS", "INGREDIENT_REFRESH_DAYS", "SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"];
let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = {};
  ENV_KEYS.forEach((k) => {
    saved[k] = process.env[k];
    delete process.env[k];
  });
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-key"; // createClient is faked: no request is made
  db.rows = {};
  db.upserts = [];
});
afterEach(() => {
  ENV_KEYS.forEach((k) => {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  });
});

function seed(name: string, ageDays: number, productType = "food") {
  const at = new Date(Date.now() - ageDays * day).toISOString();
  db.rows[name + "|" + productType] = {
    ingredient_name: name, product_type: productType, status: "safe", rationale: "cached", description: "d", edge_cases: "",
    source_url: "https://example.org/x", ewg_score: null, research_sources: null, suggested_matches: null, confidence: 0.9,
    analysis_version: 1, created_at: at, updated_at: at, last_analyzed_at: at,
  };
}

function build() {
  // Storage on, exactly as the server builds it: aiVettingService passes
  // INGREDIENT_REFRESH_DAYS to the analysis service's constructor.
  const service = new AIVettingService("groq", undefined, undefined, undefined, true);
  const provider = {
    analyzeIngredient: vi.fn(async (_name: string) => ({ status: "caution", rationale: "fresh", description: "", edgeCases: "", confidence: 0.8 })),
  };
  (service as any).aiProvider = provider;
  (service as any).sleep = vi.fn().mockResolvedValue(undefined);
  return { service, provider };
}

const aged = (d: number) => ({ name: "sugar", lastAnalyzedAt: new Date(Date.now() - d * day).toISOString() } as unknown as IngredientAnalysis);

describe("IngredientAnalysisService.shouldRefreshAnalysis: the ingest reuse window", () => {
  it("defaults to 90 days: a 45-day-old row is reused, a 95-day-old row is not", () => {
    const svc = new IngredientAnalysisService();
    expect(svc.shouldRefreshAnalysis(aged(45))).toBe(false);
    expect(svc.shouldRefreshAnalysis(aged(95))).toBe(true);
  });
  it("ignores the legacy constructor argument (the server still passes INGREDIENT_REFRESH_DAYS)", () => {
    const svc = new IngredientAnalysisService(30);
    expect(svc.shouldRefreshAnalysis(aged(45))).toBe(false);
  });
  it("INGEST_REUSE_DAYS sets the window; a malformed value falls back to 90 instead of disabling expiry", () => {
    process.env.INGEST_REUSE_DAYS = "10";
    expect(new IngredientAnalysisService().shouldRefreshAnalysis(aged(20))).toBe(true);
    process.env.INGEST_REUSE_DAYS = "oops";
    const svc = new IngredientAnalysisService();
    expect(svc.shouldRefreshAnalysis(aged(95))).toBe(true);
    expect(svc.shouldRefreshAnalysis(aged(45))).toBe(false);
  });
  it("a missing or unparseable timestamp is handled as before", () => {
    const svc = new IngredientAnalysisService();
    expect(svc.shouldRefreshAnalysis(null)).toBe(true);
    expect(svc.shouldRefreshAnalysis({ name: "x" } as unknown as IngredientAnalysis)).toBe(false);
    expect(svc.shouldRefreshAnalysis({ name: "x", lastAnalyzedAt: "not a date" } as unknown as IngredientAnalysis)).toBe(true);
  });
});

describe("through the real AIVettingService", () => {
  it("INGREDIENT_REFRESH_DAYS no longer shortens the ingest reuse window: a 45-day row still comes from the cache", async () => {
    process.env.INGREDIENT_REFRESH_DAYS = "7";
    seed("sugar", 45);
    const { service, provider } = build();
    const out = await service.analyzeIngredient("Sugar", "food");
    expect(out.rationale).toBe("cached");
    expect(provider.analyzeIngredient).not.toHaveBeenCalled();
  });

  it("INGEST_REUSE_DAYS=10 makes the same 45-day row stale: it is analysed again", async () => {
    process.env.INGREDIENT_REFRESH_DAYS = "7";
    process.env.INGEST_REUSE_DAYS = "10";
    seed("sugar", 45);
    const { service, provider } = build();
    const out = await service.analyzeIngredient("Sugar", "food");
    expect(out.rationale).toBe("fresh");
    expect(provider.analyzeIngredient).toHaveBeenCalledTimes(1);
  });

  it("past the default window a row is analysed again", async () => {
    seed("sugar", 95);
    const { service, provider } = build();
    expect((await service.analyzeIngredient("Sugar", "food")).rationale).toBe("fresh");
    expect(provider.analyzeIngredient).toHaveBeenCalledTimes(1);
  });

  it("the batch path (the daily ingest) uses the same window", async () => {
    seed("sugar", 45);
    seed("salt", 95);
    const { service, provider } = build();
    const out = await service.analyzeIngredients(["Sugar", "Salt"], "food");
    expect(out.map((a) => a.rationale)).toEqual(["cached", "fresh"]);
    expect(provider.analyzeIngredient).toHaveBeenCalledTimes(1);
  });
});

describe("forced refresh", () => {
  it("inside the reuse window a row is served from the cache unless the call is forced", async () => {
    seed("sugar", 20);
    const { service, provider } = build();
    expect((await service.analyzeIngredient("Sugar", "food")).rationale).toBe("cached");
    expect(provider.analyzeIngredient).not.toHaveBeenCalled();

    const forced = await withForcedRefresh(() => service.analyzeIngredient("Sugar", "food"));
    expect(forced.rationale).toBe("fresh");
    expect(provider.analyzeIngredient).toHaveBeenCalledTimes(1);
    expect(db.upserts).toHaveLength(1); // the renewed row was written back
  });

  it("the forced scope covers only its own call chain: a concurrent plain call still uses the cache", async () => {
    seed("sugar", 20);
    seed("salt", 20);
    const { service, provider } = build();
    const [a, b] = await Promise.all([
      withForcedRefresh(() => service.analyzeIngredient("Sugar", "food")),
      service.analyzeIngredient("Salt", "food"),
    ]);
    expect([a.rationale, b.rationale]).toEqual(["fresh", "cached"]);
    expect(provider.analyzeIngredient).toHaveBeenCalledTimes(1);
  });

  it("the scope ends with the call", async () => {
    expect(isRefreshForced()).toBe(false);
    await withForcedRefresh(async () => {
      expect(isRefreshForced()).toBe(true);
      await Promise.resolve();
      expect(isRefreshForced()).toBe(true);
    });
    expect(isRefreshForced()).toBe(false);
  });
});
