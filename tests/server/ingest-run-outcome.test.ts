/**
 * Run outcome and discovery telemetry (ingest reliability design A and C3):
 * the pure parts. A daily run that created nothing must say whether the
 * supply was really empty or simply unknown because searches went unanswered.
 */
import { describe, it, expect } from "vitest";
import {
  summarizeDiscovery,
  emptyRunVerdict,
  discoveryFailed,
  dailyRunOutcome,
  buildRunSummary,
  exhaustedSlotLabels,
  aggregateDiscovery,
  EXHAUSTED_RETRY_DAYS,
  MAX_SKIP_LABELS,
  type DiscoverySummary,
} from "../../server/services/ingestTelemetry";
import type { DiscoveryRecord } from "../../server/services/offHttp";

const NOW = Date.UTC(2026, 11, 5, 9, 0, 0);
const auth: DiscoveryRecord = { type: "auth", state: "anonymous" };

function req(status: number | null, outcome: string, reason: string, label = "food:en:snacks:p1"): DiscoveryRecord {
  return { type: "request", host: "off", kind: "search", label, attempt: 1, status, ms: 900, outcome, reason } as DiscoveryRecord;
}
function slot(label: string, outcome: string, eligible: number, reason = "results", via = "off"): DiscoveryRecord {
  return { type: "slot", label, via, outcome, reason, eligible, gated: {}, readsUsed: 0, readsFailed: 0 } as DiscoveryRecord;
}
const queue0 = { claimed: 0, enqueued: 0, released: 0, failed: 0 };

describe("summarizeDiscovery / emptyRunVerdict (amended legacy rule)", () => {
  it("no records at all is the legacy (mocked) case", () => {
    expect(emptyRunVerdict(summarizeDiscovery([]))).toEqual({ outcome: "no_candidates", legacy: true });
  });
  it("an auth record but no search sent is an error, not legacy", () => {
    const v = emptyRunVerdict(summarizeDiscovery([auth]));
    expect(v.outcome).toBe("error");
    expect(v.legacy).toBe(false);
    expect(v.message).toMatch(/no search sent/);
  });
  it("a throttled slot is an error that says the supply is unknown", () => {
    const s = summarizeDiscovery([
      auth,
      req(503, "throttled", "anon_search_wall"),
      req(503, "throttled", "anon_search_wall"),
      slot("food:en:snacks:p1", "throttled", 0, "anon_search_wall"),
    ]);
    expect(s.statuses).toEqual({ "503": 2 });
    expect(emptyRunVerdict(s).message).toMatch(/1 of 1 discovery searches unanswered \(anon_search_wall\); supply unknown, not exhausted/);
  });
  it("timeouts are counted under their reason", () => {
    expect(summarizeDiscovery([auth, req(null, "error", "timeout")]).statuses).toEqual({ timeout: 1 });
  });
  it("every slot answered and empty is a genuine no_candidates", () => {
    const s = summarizeDiscovery([auth, req(200, "empty", "no_matches"), slot("food:en:snacks:p1", "empty", 0, "no_matches")]);
    expect(emptyRunVerdict(s)).toEqual({ outcome: "no_candidates", legacy: false });
    expect(discoveryFailed(s)).toBe(false);
  });
});

describe("dailyRunOutcome", () => {
  const failed = summarizeDiscovery([auth, req(503, "throttled", "anon_search_wall"), slot("food:en:snacks:p1", "throttled", 0, "anon_search_wall")]);
  const fine = summarizeDiscovery([auth, req(200, "ok", "results"), slot("food:en:snacks:p1", "ok", 3)]);

  it("failed searches and nothing found: error, never no_candidates", () => {
    expect(dailyRunOutcome({ counts: {}, candidates: 0, discovery: failed, dedupErrors: 0 }).outcome).toBe("error");
  });
  it("a thrown discovery with nothing found: error", () => {
    expect(dailyRunOutcome({ counts: {}, candidates: 0, discovery: summarizeDiscovery([]), dedupErrors: 0, discoveryError: "boom" })).toEqual({
      outcome: "error",
      message: "discovery failed: boom",
    });
  });
  it("failed duplicate checks with nothing found: error (unchanged rule)", () => {
    expect(dailyRunOutcome({ counts: {}, candidates: 0, discovery: fine, dedupErrors: 2 }).message).toMatch(/2 duplicate check/);
  });
  it("answered searches with nothing found: no_candidates", () => {
    const dry = summarizeDiscovery([auth, req(200, "empty", "no_matches"), slot("food:en:snacks:p1", "empty", 0, "no_matches")]);
    expect(dailyRunOutcome({ counts: {}, candidates: 0, discovery: dry, dedupErrors: 0 }).outcome).toBe("no_candidates");
  });
  it("a legacy (record-less) discovery with nothing found stays no_candidates", () => {
    expect(dailyRunOutcome({ counts: {}, candidates: 0, discovery: summarizeDiscovery([]), dedupErrors: 0 }).outcome).toBe("no_candidates");
  });
  it("a productive run keeps its count-based outcome even if some searches failed", () => {
    expect(dailyRunOutcome({ counts: { productsCreated: 1, drafts: 1 }, candidates: 1, discovery: failed, dedupErrors: 0 }).outcome).toBe("ok");
  });
  it("candidates but nothing created while searches failed: error, not ok", () => {
    expect(dailyRunOutcome({ counts: { skipped: 1 }, candidates: 1, discovery: failed, dedupErrors: 0 }).outcome).toBe("error");
    expect(dailyRunOutcome({ counts: { skipped: 1 }, candidates: 1, discovery: fine, dedupErrors: 0 }).outcome).toBe("ok");
  });
  it("a run without discovery is judged by its counts alone", () => {
    expect(dailyRunOutcome({ counts: { failed: 1 }, candidates: 1, discovery: null, dedupErrors: 0 }).outcome).toBe("error");
    expect(dailyRunOutcome({ counts: { productsCreated: 1, failed: 1 }, candidates: 2, discovery: null, dedupErrors: 0 }).outcome).toBe("partial");
  });
});

describe("buildRunSummary", () => {
  it("is small and carries no names or URLs", () => {
    const d = summarizeDiscovery([auth, req(503, "throttled", "anon_search_wall"), slot("food:en:snacks:p1", "throttled", 0, "anon_search_wall")]);
    const s = buildRunSummary(d, 0, queue0);
    expect(s).toEqual({ v: 1, searches: 1, searchFailedSlots: 1, searchFailed: true, throttled: true, statuses: { "503": 1 }, candidates: 0, queue: queue0 });
    expect(JSON.stringify(s)).not.toMatch(/http|snacks/);
  });
  it("no discovery (nothing searched): nothing failed", () => {
    expect(buildRunSummary(null, 1, { ...queue0, claimed: 1 })).toMatchObject({ searches: 0, searchFailed: false, throttled: false });
  });
  it("a thrown discovery counts as a failed search", () => {
    expect(buildRunSummary(summarizeDiscovery([]), 0, queue0, "boom")).toMatchObject({ searchFailed: true });
  });
});

describe("exhaustedSlotLabels", () => {
  const run = (daysAgo: number, slots: DiscoveryRecord[]) => ({
    startedAt: new Date(NOW - daysAgo * 86_400_000).toISOString(),
    discovery: summarizeDiscovery([auth].concat(slots)),
  });

  it("two dry answers in a row skip the label; a failed or productive answer does not", () => {
    const labels = exhaustedSlotLabels(
      [
        run(1, [slot("food:en:fermented-foods:p1", "ok", 0), slot("food:en:snacks:p1", "ok", 2), slot("beauty:india:p2", "throttled", 0, "anon_search_wall")]),
        run(3, [slot("food:en:fermented-foods:p1", "empty", 0, "no_matches"), slot("food:en:snacks:p1", "ok", 0), slot("beauty:india:p2", "ok", 0)]),
        run(5, [slot("beauty:india:p2", "ok", 0)]),
      ],
      NOW
    );
    expect(labels).toEqual(["food:en:fermented-foods:p1"]);
  });
  it("a Search-a-licious stand-in answer does not count as a dry answer (its reads are capped)", () => {
    const labels = exhaustedSlotLabels(
      [
        run(1, [slot("food:en:snacks:p1", "ok", 0, "results", "sal")]),
        run(2, [slot("food:en:snacks:p1", "ok", 0)]),
        run(3, [slot("food:en:snacks:p1", "ok", 0)]),
      ],
      NOW
    );
    expect(labels).toEqual([]);
  });
  it("a skipped label gets one more try after the retry period", () => {
    const old = EXHAUSTED_RETRY_DAYS + 1;
    expect(exhaustedSlotLabels([run(old, [slot("food:en:beverages:p1", "ok", 0)]), run(old + 2, [slot("food:en:beverages:p1", "ok", 0)])], NOW)).toEqual([]);
  });
  it("never skips more than MAX_SKIP_LABELS", () => {
    const many = ["a", "b", "c", "d", "e", "f"].map((c) => slot("food:en:" + c + ":p1", "ok", 0));
    expect(exhaustedSlotLabels([run(1, many), run(2, many)], NOW).length).toBe(MAX_SKIP_LABELS);
  });
  it("runs without discovery detail (older runs, queue-only runs) change nothing", () => {
    expect(exhaustedSlotLabels([{ startedAt: new Date(NOW - 86_400_000).toISOString(), discovery: null }], NOW)).toEqual([]);
  });
});

describe("aggregateDiscovery", () => {
  it("sums searches, failures, statuses and failure reasons over runs with discovery", () => {
    const a: DiscoverySummary = summarizeDiscovery([
      auth,
      req(503, "throttled", "anon_search_wall"),
      req(200, "ok", "results", "food:en:snacks:p1"),
      slot("food:en:x:p1", "throttled", 0, "anon_search_wall"),
      slot("food:en:snacks:p1", "ok", 1, "results", "sal"),
    ]);
    const agg = aggregateDiscovery([{ discovery: a }, { discovery: null }]);
    expect(agg).toMatchObject({ runs: 2, runsWithDiscovery: 1, searches: 2, failedSlots: 1, searchFailedRuns: 1, throttledRuns: 1, fallbackRuns: 1 });
    expect(agg.statuses).toEqual({ "503": 1, "200": 1 });
    expect(agg.failReasons).toEqual({ anon_search_wall: 1 });
  });
  it("no runs and queue-only runs aggregate to zeros", () => {
    const zero = { runs: 0, runsWithDiscovery: 0, searches: 0, failedSlots: 0, searchFailedRuns: 0, throttledRuns: 0, fallbackRuns: 0, statuses: {}, failReasons: {} };
    expect(aggregateDiscovery([])).toEqual(zero);
    expect(aggregateDiscovery([{ discovery: null }, { discovery: null }])).toEqual({ ...zero, runs: 2 });
  });
  it("a healthy day adds searches and counts no failure", () => {
    const ok = summarizeDiscovery([auth, req(200, "ok", "results"), slot("food:en:snacks:p1", "ok", 2)]);
    expect(aggregateDiscovery([{ discovery: ok }])).toMatchObject({ runsWithDiscovery: 1, searches: 1, failedSlots: 0, searchFailedRuns: 0, throttledRuns: 0, fallbackRuns: 0, statuses: { "200": 1 }, failReasons: {} });
  });
});
