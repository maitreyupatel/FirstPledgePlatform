/**
 * Discovery telemetry (ingest_runs.detail.discovery): the pure parts.
 * A run that found nothing must say whether the supply was really empty or
 * simply unknown because searches went unanswered.
 */
import { describe, it, expect } from "vitest";
import { summarizeDiscovery, emptyRunVerdict, discoveryFailed } from "../../server/services/ingestTelemetry";
import type { DiscoveryRecord } from "../../server/services/offHttp";

const auth: DiscoveryRecord = { type: "auth", state: "anonymous" };

function req(status: number | null, outcome: string, reason: string, label = "food:en:snacks:p1", host = "off"): DiscoveryRecord {
  return { type: "request", host, kind: "search", label, attempt: 1, status, ms: 900, outcome, reason } as DiscoveryRecord;
}
function slot(label: string, outcome: string, eligible: number, reason = "results", via = "off", extra: object = {}): DiscoveryRecord {
  return { type: "slot", label, via, outcome, reason, eligible, gated: {}, readsUsed: 0, readsFailed: 0, ...extra } as DiscoveryRecord;
}

describe("summarizeDiscovery / emptyRunVerdict", () => {
  it("no records at all is a legacy (mocked) service: no_candidates as before", () => {
    const s = summarizeDiscovery([]);
    expect(s.records).toBe(0);
    expect(emptyRunVerdict(s)).toEqual({ outcome: "no_candidates", legacy: true });
    expect(discoveryFailed(s)).toBe(false);
  });

  it("one throttled slot is an error that says the supply is unknown, not exhausted", () => {
    const s = summarizeDiscovery([auth, req(503, "throttled", "anon_search_wall"), slot("food:en:snacks:p1", "throttled", 0, "anon_search_wall")]);
    const v = emptyRunVerdict(s);
    expect(v.outcome).toBe("error");
    expect(v.legacy).toBe(false);
    expect(v.message).toMatch(/1 of 1 discovery searches unanswered \(anon_search_wall\); supply unknown, not exhausted/);
    expect(discoveryFailed(s)).toBe(true);
  });

  it("every slot answered and empty is a genuine no_candidates, not legacy", () => {
    const s = summarizeDiscovery([auth, req(200, "empty", "no_matches"), slot("food:en:snacks:p1", "empty", 0, "no_matches")]);
    expect(emptyRunVerdict(s)).toEqual({ outcome: "no_candidates", legacy: false });
    expect(discoveryFailed(s)).toBe(false);
  });

  it("requests sent but no slot run is an error (no search sent)", () => {
    const s = summarizeDiscovery([auth, req(503, "throttled", "http_503")]);
    expect(emptyRunVerdict(s)).toMatchObject({ outcome: "error", legacy: false });
    expect(emptyRunVerdict(s).message).toMatch(/no search sent/);
  });

  it("the auth record alone (nothing was sent, e.g. the deadline had passed) is an error, not legacy", () => {
    const s = summarizeDiscovery([auth]);
    expect(s.records).toBe(1);
    const v = emptyRunVerdict(s);
    expect(v).toMatchObject({ outcome: "error", legacy: false });
    expect(v.message).toMatch(/no search sent/);
  });

  it("a slot rescued by Search-a-licious is not a failed slot, and fallbackUsed is set", () => {
    const s = summarizeDiscovery([
      auth,
      req(503, "throttled", "anon_search_wall"),
      req(200, "ok", "results", "food:en:snacks:p1:sal", "sal"),
      slot("food:en:snacks:p1", "ok", 1, "results", "sal", { fallbackFrom: "anon_search_wall" }),
    ]);
    expect(s.failedSlots).toBe(0);
    expect(s.fallbackUsed).toBe(true);
    expect(discoveryFailed(s)).toBe(false);
  });

  it("counts HTTP statuses over all requests, and the reason when no response arrived", () => {
    const s = summarizeDiscovery([auth, req(503, "throttled", "anon_search_wall"), req(503, "throttled", "anon_search_wall"), req(null, "error", "timeout"), req(200, "ok", "results")]);
    expect(s.statuses).toEqual({ "503": 2, timeout: 1, "200": 1 });
    expect(s.requests).toBe(4);
    expect(s.byOutcome).toEqual({ throttled: 2, error: 1, ok: 1 });
  });

  it("keeps at most 20 calls but still counts every request", () => {
    const many: DiscoveryRecord[] = [auth];
    for (let i = 0; i < 30; i++) many.push(req(200, "ok", "results", "food:en:snacks:p" + i));
    const s = summarizeDiscovery(many);
    expect(s.calls).toHaveLength(20);
    expect(s.requests).toBe(30);
    expect(s.statuses).toEqual({ "200": 30 });
  });

  it("copies allow-listed fields only: extra keys such as a url or a cookie never leak", () => {
    const dirty = { ...req(503, "throttled", "http_503"), url: "https://world.openfoodfacts.org/x?secret=1", cookie: "session=zzz" } as unknown as DiscoveryRecord;
    const dirtySlot = { ...slot("food:en:snacks:p1", "throttled", 0, "http_503"), url: "https://leak.example/y" } as unknown as DiscoveryRecord;
    const json = JSON.stringify(summarizeDiscovery([auth, dirty, dirtySlot]));
    expect(json).not.toContain("secret=1");
    expect(json).not.toContain("session=zzz");
    expect(json).not.toContain("leak.example");
    expect(json).not.toContain("https://");
  });
});
