/**
 * /api/health verdict: "ok" | "degraded" plus machine-readable reasons.
 *
 * Until 2026-12 the endpoint hard-coded status "ok" (server/index.ts:196),
 * so on 2026-12-04 it said "ok" while catalog.stale was true. A plain
 * keyword monitor can now alert on "degraded"; the GitHub health watch maps
 * each code to fail or warn (.github/scripts/health-watch.mjs).
 *
 * reasons  -> status "degraded"; each is a real problem (the watch FAILS)
 * warnings -> status stays "ok"; a single bad run (the watch WARNS)
 *
 * Pure: derived only from the body the endpoint already computes, so every
 * existing field keeps its meaning and HTTP stays 200.
 */

export type HealthStatus = "ok" | "degraded";

export type HealthReason =
  | "catalog_unreadable" // catalog.error: DB unreachable or credentials wrong
  | "catalog_empty" // no published product at all
  | "catalog_stale" // 72h with no new product of ANY status
  | "run_log_unreadable" // ingest.error: ingest_runs unreadable
  | "no_scheduled_run" // ingest === null: no scheduled daily-ingest run recorded
  | "ingest_overdue"; // ingest.stale: last scheduled run started > 26h ago

export type HealthWarning = "last_run_error" | "last_run_killed";

export interface HealthVerdict {
  status: HealthStatus;
  reasons: HealthReason[];
  warnings: HealthWarning[];
}

/** The parts of computeHealthBody()'s result the verdict reads. */
export interface HealthInput {
  catalog?: { published?: unknown; stale?: unknown; error?: unknown } | null;
  ingest?: { lastOutcome?: unknown; stale?: unknown; error?: unknown } | null;
}

export function deriveHealthStatus(body: HealthInput): HealthVerdict {
  const reasons: HealthReason[] = [];
  const warnings: HealthWarning[] = [];

  const catalog = body.catalog;
  if (!catalog || typeof catalog !== "object" || catalog.error !== undefined) {
    reasons.push("catalog_unreadable");
  } else {
    if (catalog.published === 0) reasons.push("catalog_empty");
    if (catalog.stale === true) reasons.push("catalog_stale");
  }

  const ingest = body.ingest;
  if (ingest === null || ingest === undefined) {
    reasons.push("no_scheduled_run");
  } else if (ingest.error !== undefined) {
    reasons.push("run_log_unreadable");
  } else {
    if (ingest.stale === true) reasons.push("ingest_overdue");
    if (ingest.lastOutcome === "error") warnings.push("last_run_error");
    if (ingest.lastOutcome === "killed") warnings.push("last_run_killed");
  }

  return { status: reasons.length > 0 ? "degraded" : "ok", reasons, warnings };
}
