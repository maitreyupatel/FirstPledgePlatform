/**
 * The GitHub health watch's decision logic (.github/scripts/health-watch.mjs).
 *
 * The watch failed 4 times in Oct-Nov 2026 and nobody acted; it now opens one
 * issue. Server reasons always fail, warnings warn, and the watch re-checks
 * the raw fields so a server that stops deriving a reason cannot turn it green.
 */
import { describe, it, expect } from "vitest";
import { evaluateHealth, renderReport, MESSAGES } from "../../.github/scripts/health-watch.mjs";
import { deriveHealthStatus } from "../../server/services/healthStatus";

type Body = {
  catalog: Record<string, unknown> | null;
  ingest: Record<string, unknown> | null;
};

const healthy: Body = {
  catalog: { published: 60, drafts: 71, lastCreatedAt: "2026-12-04T09:03:21Z", lastPublishedAt: "2026-12-04T09:03:20Z", stale: false },
  ingest: { lastRunAt: "2026-12-04T09:01:35Z", lastOutcome: "ok", hoursSinceLastRun: 12.4, stale: false },
};

/** What the new /api/health returns for a body. */
const served = (b: Body) => JSON.stringify({ ...deriveHealthStatus(b as never), timestamp: "2026-12-05T10:50:00Z", ...b });
const codes = (list: Array<{ code: string }>) => list.map((x) => x.code);
const check = (b: Body) => evaluateHealth({ httpCode: 200, bodyText: served(b) });

describe("evaluateHealth", () => {
  it("unreachable, non-200 and non-JSON answers fail", () => {
    expect(codes(evaluateHealth({ httpCode: 0, bodyText: "" }).fails)).toEqual(["api_unreachable"]);
    expect(evaluateHealth({ httpCode: 500, bodyText: "{}" }).result).toBe("fail");
    expect(codes(evaluateHealth({ httpCode: 200, bodyText: "<html>" }).fails)).toEqual(["bad_response"]);
  });

  it("healthy is ok; one bad run is a warning, not a failure", () => {
    expect(check(healthy).result).toBe("ok");
    const w = check({ ...healthy, ingest: { ...healthy.ingest, lastOutcome: "killed" } });
    expect(w.result).toBe("warn");
    expect(codes(w.warns)).toEqual(["last_run_killed"]);
  });

  it("the pre-change production body fails: stale catalog and no reasons[]", () => {
    const old = {
      status: "ok",
      timestamp: "2026-12-04T21:28:23.110Z",
      catalog: { published: 60, drafts: 71, lastCreatedAt: "2026-12-01T09:03:21.526778+00:00", lastPublishedAt: "2026-12-01T09:03:20.824+00:00", stale: true },
      ingest: { lastRunAt: "2026-12-04T09:01:35.582657+00:00", lastOutcome: "no_candidates", hoursSinceLastRun: 12.4, stale: false },
    };
    expect(codes(evaluateHealth({ httpCode: 200, bodyText: JSON.stringify(old) }).fails)).toEqual(["catalog_stale", "missing_reasons"]);
  });

  it("a reason found by both the server and the field check is listed once, with detail", () => {
    const r = check({ ...healthy, catalog: { ...healthy.catalog, stale: true } });
    expect(codes(r.fails)).toEqual(["catalog_stale"]);
    expect(r.fails[0].message).toMatch(/last product/);
  });

  it("today's run missing (last scheduled run > 24.5h ago) fails before the server's 26h flag", () => {
    expect(codes(check({ ...healthy, ingest: { ...healthy.ingest, hoursSinceLastRun: 25.7 } }).fails)).toEqual(["ingest_missed_today"]);
  });

  it("a reason this watch does not know still fails", () => {
    const body = JSON.parse(served(healthy));
    body.status = "degraded";
    body.reasons = ["new_future_reason"];
    expect(codes(evaluateHealth({ httpCode: 200, bodyText: JSON.stringify(body) }).fails)).toEqual(["new_future_reason"]);
  });

  it("a simulated failure (workflow_dispatch simulate=fail) fails a healthy check", () => {
    expect(evaluateHealth({ httpCode: 200, bodyText: served(healthy), simulateFailure: true }).result).toBe("fail");
  });

  it("the server verdict and the watch never disagree", () => {
    const fixtures: Body[] = [
      healthy,
      { ...healthy, catalog: { error: "unavailable" } },
      { ...healthy, catalog: { ...healthy.catalog, published: 0 } },
      { ...healthy, catalog: { ...healthy.catalog, stale: true } },
      { ...healthy, ingest: null },
      { ...healthy, ingest: { error: "unavailable" } },
      { ...healthy, ingest: { ...healthy.ingest, stale: true, hoursSinceLastRun: 27 } },
    ];
    for (let i = 0; i < fixtures.length; i++) {
      const server = deriveHealthStatus(fixtures[i] as never);
      const watch = check(fixtures[i]);
      for (let j = 0; j < server.reasons.length; j++) expect(codes(watch.fails)).toContain(server.reasons[j]);
      expect(watch.result === "fail").toBe(server.status === "degraded");
    }
  });

  it("every server reason has a remediation message", () => {
    const reasons = ["catalog_unreadable", "catalog_empty", "catalog_stale", "run_log_unreadable", "no_scheduled_run", "ingest_overdue", "last_run_error", "last_run_killed"];
    for (let i = 0; i < reasons.length; i++) expect(typeof (MESSAGES as Record<string, string>)[reasons[i]]).toBe("string");
  });
});

describe("renderReport", () => {
  it("lists the failing codes and the response body", () => {
    const ev = check({ ...healthy, catalog: { ...healthy.catalog, stale: true } });
    const md = renderReport(ev, { url: "https://x/api/health", runUrl: "https://github.com/o/r/actions/runs/1", checkedAt: "2026-12-05T11:00:00Z" });
    expect(md).toMatch(/Production is unhealthy/);
    expect(md).toMatch(/`catalog_stale`/);
    expect(md).toMatch(/```json/);
  });

  it("says healthy again when the check passes (the closing comment)", () => {
    const md = renderReport(check(healthy), { url: "u", runUrl: "r", checkedAt: "t" });
    expect(md).toMatch(/Production is healthy again/);
  });
});
