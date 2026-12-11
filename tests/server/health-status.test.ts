/**
 * /api/health verdict (Dec 2026).
 *
 * The endpoint hard-coded status "ok" (server/index.ts:196): on 2026-12-04 it
 * answered "ok" with catalog.stale true. deriveHealthStatus turns the body the
 * endpoint already computes into "ok" | "degraded" plus reasons, so a plain
 * keyword monitor can alert, and the GitHub watch can map reasons to fail/warn.
 */
import { describe, it, expect } from "vitest";
import { deriveHealthStatus } from "../../server/services/healthStatus";

const healthy = {
  catalog: { published: 60, drafts: 71, lastCreatedAt: "2026-12-04T09:03:21Z", lastPublishedAt: "2026-12-04T09:03:20Z", stale: false },
  ingest: { lastRunAt: "2026-12-04T09:01:35Z", lastOutcome: "ok", hoursSinceLastRun: 12.4, stale: false },
};

describe("deriveHealthStatus", () => {
  it("a healthy body is ok with no reasons", () => {
    expect(deriveHealthStatus(healthy)).toEqual({ status: "ok", reasons: [], warnings: [] });
  });

  it("production on 2026-12-04T21:28Z (said ok) is degraded: catalog_stale", () => {
    const prod = {
      status: "ok",
      timestamp: "2026-12-04T21:28:23.110Z",
      catalog: { published: 60, drafts: 71, lastCreatedAt: "2026-12-01T09:03:21.526778+00:00", lastPublishedAt: "2026-12-01T09:03:20.824+00:00", stale: true },
      ingest: { lastRunAt: "2026-12-04T09:01:35.582657+00:00", lastOutcome: "no_candidates", hoursSinceLastRun: 12.4, stale: false },
    };
    expect(deriveHealthStatus(prod)).toEqual({ status: "degraded", reasons: ["catalog_stale"], warnings: [] });
  });

  it("each problem has its own reason", () => {
    expect(deriveHealthStatus({ ...healthy, catalog: { error: "unavailable" } }).reasons).toEqual(["catalog_unreadable"]);
    expect(deriveHealthStatus({ ...healthy, catalog: null }).reasons).toEqual(["catalog_unreadable"]);
    expect(deriveHealthStatus({ ...healthy, catalog: { ...healthy.catalog, published: 0 } }).reasons).toEqual(["catalog_empty"]);
    expect(deriveHealthStatus({ ...healthy, ingest: null }).reasons).toEqual(["no_scheduled_run"]);
    expect(deriveHealthStatus({ ...healthy, ingest: { error: "unavailable" } }).reasons).toEqual(["run_log_unreadable"]);
    expect(deriveHealthStatus({ ...healthy, ingest: { ...healthy.ingest, stale: true } }).reasons).toEqual(["ingest_overdue"]);
  });

  it("an empty catalog is empty, not stale (catalog.stale needs a lastCreatedAt)", () => {
    const empty = { published: 0, drafts: 0, lastCreatedAt: null, lastPublishedAt: null, stale: false };
    expect(deriveHealthStatus({ ...healthy, catalog: empty }).reasons).toEqual(["catalog_empty"]);
  });

  it("the database down reports both reads", () => {
    expect(deriveHealthStatus({ catalog: { error: "unavailable" }, ingest: { error: "unavailable" } })).toEqual({
      status: "degraded",
      reasons: ["catalog_unreadable", "run_log_unreadable"],
      warnings: [],
    });
  });

  it("one bad run warns but does not degrade", () => {
    expect(deriveHealthStatus({ ...healthy, ingest: { ...healthy.ingest, lastOutcome: "error" } })).toEqual({
      status: "ok",
      reasons: [],
      warnings: ["last_run_error"],
    });
    expect(deriveHealthStatus({ ...healthy, ingest: { ...healthy.ingest, lastOutcome: "killed" } }).warnings).toEqual(["last_run_killed"]);
    expect(deriveHealthStatus({ ...healthy, ingest: { ...healthy.ingest, lastOutcome: "no_candidates" } }).status).toBe("ok");
    expect(deriveHealthStatus({ ...healthy, ingest: { ...healthy.ingest, lastOutcome: "partial" } }).status).toBe("ok");
  });
});
