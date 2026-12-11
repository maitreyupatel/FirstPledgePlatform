/**
 * Forced re-analysis, as a scope instead of a parameter.
 *
 * The analysis cache serves any row younger than the ingest reuse window
 * (INGEST_REUSE_DAYS, default 90). The weekly refresh and the admin "refresh
 * this ingredient" endpoint must renew rows that are still INSIDE that window,
 * so they run their call inside withForcedRefresh(): while it is active,
 * IngredientAnalysisService.shouldRefreshAnalysis treats every cached row as
 * stale and the normal pipeline analyses it afresh and writes it back.
 *
 * AsyncLocalStorage keeps the scope to the call chain that opened it: a
 * concurrent request in the same process is not forced.
 *
 * This is the seam used while aiVettingService.analyzeIngredient has no
 * `force` option. Once it has one (`opts.force`), callers can pass that
 * instead and this module can go.
 */
import { AsyncLocalStorage } from "node:async_hooks";

const forcedScope = new AsyncLocalStorage<{ force: true }>();

/** Runs `fn`; every cache lookup made on its behalf sees cached analyses as stale. */
export function withForcedRefresh<T>(fn: () => Promise<T>): Promise<T> {
  return forcedScope.run({ force: true }, fn);
}

/** True inside withForcedRefresh. */
export function isRefreshForced(): boolean {
  return forcedScope.getStore() !== undefined;
}
