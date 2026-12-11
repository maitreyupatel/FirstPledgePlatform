/**
 * Analysis-cache windows and the weekly refresh plan: the pure parts.
 *
 * Two windows, two jobs:
 * - INGEST_REUSE_DAYS (default 90): how old a cached analysis may be and still
 *   be REUSED by an ingest (daily cron, vet-ingredients, admin re-ingest).
 * - INGREDIENT_REFRESH_DAYS (default 30): from what age a row is DUE for the
 *   weekly refresh, which renews it in the background, highest value first.
 * Before this split one number did both, so every row older than 30 days was
 * re-analysed inline by the daily run, inside its AI budget.
 */
import { analysisCacheKey } from "../utils/cacheKey";
import { genericDeclarationVerdict } from "./genericDeclarations";
import type { ProductType } from "@shared/types";

export const DEFAULT_REUSE_DAYS = 90;
export const DEFAULT_REFRESH_DAYS = 30;

/**
 * Whole days from an env string. Unset, blank or malformed ("30d", "abc")
 * gives the default, never NaN: `days > NaN` is always false, which silently
 * meant "never stale" (the analysis cache) and an Invalid Date cutoff (the
 * weekly refresh) before this helper.
 */
export function readDaysEnv(raw: string | undefined, fallback: number, min = 1, max = 3650): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

export function cacheWindows(env: { [k: string]: string | undefined }): { reuseDays: number; refreshDays: number } {
  return {
    reuseDays: readDaysEnv(env.INGEST_REUSE_DAYS, DEFAULT_REUSE_DAYS),
    refreshDays: readDaysEnv(env.INGREDIENT_REFRESH_DAYS, DEFAULT_REFRESH_DAYS),
  };
}

export interface StaleRow {
  ingredient_name: string;
  product_type: string;
  last_analyzed_at: string;
}

/** One ingredient line of one stored product. */
export interface IngredientRef {
  name: string;
  productType: string;
  published: boolean;
}

export type RefreshTier = "published" | "draft" | "unranked";

export interface RefreshPick {
  ingredient_name: string;
  product_type: string;
  tier: RefreshTier;
  ageDays: number;
  /** Stored products whose ingredient list uses this row. */
  products: number;
}

export interface RefreshPlan {
  mode: "priority" | "oldest_first";
  picks: RefreshPick[];
  due: { published: number; draft: number; unreferenced: number };
  skipped: { legacyKey: number; generic: number };
}

function ageDays(iso: string, nowMs: number): number {
  const t = Date.parse(iso);
  return t > 0 ? Math.floor((nowMs - t) / 86400000) : 0;
}

/**
 * Which due rows the weekly refresh renews, given its row limit.
 *
 * With references (`refs` not null): rows used by PUBLISHED products first,
 * then rows used only by drafts; oldest first within a tier, then the most
 * used. Rows no stored product uses are never refreshed: an ingest that needs
 * one later re-analyses it inline if it is past the reuse window.
 * Without references (the lookup failed): the old behaviour, oldest first.
 * Legacy-key rows and generic declarations are skipped either way
 * (the same rules the refresh cron always applied).
 */
export function planRefresh(stale: StaleRow[], refs: IngredientRef[] | null, limit: number, nowMs: number): RefreshPlan {
  const plan: RefreshPlan = {
    mode: refs ? "priority" : "oldest_first",
    picks: [],
    due: { published: 0, draft: 0, unreferenced: 0 },
    skipped: { legacyKey: 0, generic: 0 },
  };
  const usage: { [key: string]: { published: number; draft: number } } = {};
  (refs || []).forEach((r) => {
    const key = analysisCacheKey(r.name) + "|" + r.productType;
    const u = usage[key] || (usage[key] = { published: 0, draft: 0 });
    if (r.published) u.published++;
    else u.draft++;
  });

  const candidates: RefreshPick[] = [];
  stale.forEach((row) => {
    if (analysisCacheKey(row.ingredient_name) !== row.ingredient_name) {
      plan.skipped.legacyKey++;
      return;
    }
    if (genericDeclarationVerdict(row.ingredient_name, row.product_type as ProductType)) {
      plan.skipped.generic++;
      return;
    }
    const u = usage[row.ingredient_name + "|" + row.product_type];
    let tier: RefreshTier = "unranked";
    if (refs) {
      if (u && u.published > 0) tier = "published";
      else if (u && u.draft > 0) tier = "draft";
      else {
        plan.due.unreferenced++;
        return;
      }
      plan.due[tier]++;
    }
    candidates.push({
      ingredient_name: row.ingredient_name,
      product_type: row.product_type,
      tier: tier,
      ageDays: ageDays(row.last_analyzed_at, nowMs),
      products: u ? u.published + u.draft : 0,
    });
  });

  const rank: { [t: string]: number } = { published: 0, draft: 1, unranked: 2 };
  if (refs) {
    candidates.sort((a, b) => rank[a.tier] - rank[b.tier] || b.ageDays - a.ageDays || b.products - a.products);
  }
  // oldest_first keeps the query's order (last_analyzed_at ascending)
  plan.picks = candidates.slice(0, Math.max(0, limit));
  return plan;
}
