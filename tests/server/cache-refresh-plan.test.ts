/**
 * Cache windows and the weekly refresh plan (ingest design E).
 */
import { describe, it, expect } from "vitest";
import { readDaysEnv, cacheWindows, planRefresh, type StaleRow } from "../../server/services/cacheRefresh";

const NOW = Date.UTC(2026, 11, 6, 2, 0, 0);
const daysAgo = (d: number) => new Date(NOW - d * 86_400_000).toISOString();

describe("readDaysEnv / cacheWindows", () => {
  it("defaults: reuse 90, refresh 30", () => {
    expect(cacheWindows({})).toEqual({ reuseDays: 90, refreshDays: 30 });
  });
  it("malformed values fall back instead of becoming NaN", () => {
    expect(readDaysEnv("30d", 30)).toBe(30);
    expect(readDaysEnv("abc", 90)).toBe(90);
    expect(readDaysEnv("  ", 90)).toBe(90);
    expect(cacheWindows({ INGEST_REUSE_DAYS: "oops", INGREDIENT_REFRESH_DAYS: "x" })).toEqual({ reuseDays: 90, refreshDays: 30 });
  });
  it("clamps to sane bounds and whole days", () => {
    expect(readDaysEnv("0", 30)).toBe(1);
    expect(readDaysEnv("120.7", 30)).toBe(120);
    expect(readDaysEnv("99999", 30)).toBe(3650);
  });
});

describe("planRefresh", () => {
  // oldest first, as the query returns them
  const stale: StaleRow[] = [
    { ingredient_name: "preservative-e211", product_type: "food", last_analyzed_at: daysAgo(200) }, // legacy key
    { ingredient_name: "spices and condiments", product_type: "food", last_analyzed_at: daysAgo(150) }, // generic
    { ingredient_name: "dimethicone", product_type: "cosmetic", last_analyzed_at: daysAgo(140) }, // unreferenced
    { ingredient_name: "guar gum", product_type: "food", last_analyzed_at: daysAgo(100) }, // draft only
    { ingredient_name: "milk solids", product_type: "food", last_analyzed_at: daysAgo(47) }, // published x2
    { ingredient_name: "sugar", product_type: "food", last_analyzed_at: daysAgo(47) }, // published x3
    { ingredient_name: "ins 211", product_type: "food", last_analyzed_at: daysAgo(31) }, // published
  ];
  const refs = [
    { name: "Sugar", productType: "food", published: true },
    { name: "sugar", productType: "food", published: true },
    { name: "SUGAR", productType: "food", published: true },
    { name: "Milk Solids", productType: "food", published: true },
    { name: "milk solids", productType: "food", published: true },
    { name: "INS 211", productType: "food", published: true },
    { name: "Guar Gum", productType: "food", published: false },
    { name: "Sugar", productType: "cosmetic", published: true }, // other product type: not "sugar|food"
  ];

  it("published-referenced rows first, oldest first, most used on ties; drafts after; unreferenced never", () => {
    const plan = planRefresh(stale, refs, 10, NOW);
    expect(plan.mode).toBe("priority");
    expect(plan.picks.map((p) => p.ingredient_name)).toEqual(["sugar", "milk solids", "ins 211", "guar gum"]);
    expect(plan.picks[0]).toMatchObject({ tier: "published", products: 3, ageDays: 47 });
    expect(plan.due).toEqual({ published: 3, draft: 1, unreferenced: 1 });
    expect(plan.skipped).toEqual({ legacyKey: 1, generic: 1 });
  });

  it("respects the row limit", () => {
    expect(planRefresh(stale, refs, 2, NOW).picks.map((p) => p.ingredient_name)).toEqual(["sugar", "milk solids"]);
  });

  it("without references it falls back to the old oldest-first order (legacy and generic still skipped)", () => {
    const plan = planRefresh(stale, null, 3, NOW);
    expect(plan.mode).toBe("oldest_first");
    expect(plan.picks.map((p) => p.ingredient_name)).toEqual(["dimethicone", "guar gum", "milk solids"]);
  });
});
