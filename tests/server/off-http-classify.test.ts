/**
 * Open Food Facts / Open Beauty Facts / Search-a-licious HTTP layer: the pure
 * parts (response classification, Retry-After, backoff, User-Agent).
 *
 * The point of classification: a throttled or failed search must never be
 * mistaken for a genuinely empty one (a throttled day was recorded as
 * no_candidates and looked like a dry day).
 */
import { describe, it, expect } from "vitest";
import {
  classifyOffResponse,
  parseRetryAfterMs,
  backoffDelayMs,
  offUserAgent,
  type OffResponseFacts,
} from "../../server/services/offHttp";

const NOW = Date.UTC(2026, 11, 5, 9, 0, 0);
const WALL = "<html><title>Page accessible to users with an Open Food Facts account</title></html>";

function facts(over: Partial<OffResponseFacts> = {}): OffResponseFacts {
  return { host: "off", kind: "search", status: 200, contentType: "application/json", ...over };
}

describe("classifyOffResponse - throttling and failures", () => {
  it("a 503 HTML page with the account-wall marker is throttled (anon_search_wall) and retryable", () => {
    const c = classifyOffResponse(facts({ status: 503, contentType: "text/html", textSample: WALL }), NOW);
    expect(c).toMatchObject({ outcome: "throttled", reason: "anon_search_wall", retryable: true });
  });

  it("a 503 HTML page without the marker is throttled (http_503); a JSON 503 is a plain error", () => {
    expect(classifyOffResponse(facts({ status: 503, contentType: "text/html", textSample: "<html>busy</html>" }), NOW))
      .toMatchObject({ outcome: "throttled", reason: "http_503", retryable: true });
    expect(classifyOffResponse(facts({ status: 503, contentType: "application/json" }), NOW))
      .toMatchObject({ outcome: "error", reason: "http_503", retryable: true });
  });

  it("a 503 from Search-a-licious is sal_unavailable, never the OFF account wall", () => {
    const c = classifyOffResponse(facts({ host: "sal", status: 503, contentType: "text/html", textSample: WALL }), NOW);
    expect(c).toMatchObject({ outcome: "error", reason: "sal_unavailable", retryable: true });
  });

  it("a 429 is throttled and carries Retry-After in ms", () => {
    const c = classifyOffResponse(facts({ status: 429, retryAfter: "60" }), NOW);
    expect(c).toMatchObject({ outcome: "throttled", reason: "http_429", retryable: true, retryAfterMs: 60_000 });
  });

  it("a 403 is blocked and not retryable", () => {
    expect(classifyOffResponse(facts({ status: 403 }), NOW)).toMatchObject({ outcome: "blocked", reason: "http_403", retryable: false });
  });

  it("other 4xx are not retryable; 5xx are; 3xx is a non-retryable redirect", () => {
    expect(classifyOffResponse(facts({ status: 400 }), NOW)).toMatchObject({ outcome: "error", reason: "http_400", retryable: false });
    expect(classifyOffResponse(facts({ status: 404 }), NOW)).toMatchObject({ outcome: "error", reason: "http_404", retryable: false });
    for (const s of [500, 502, 504]) {
      expect(classifyOffResponse(facts({ status: s }), NOW)).toMatchObject({ outcome: "error", reason: "http_" + s, retryable: true });
    }
    expect(classifyOffResponse(facts({ status: 301 }), NOW)).toMatchObject({ outcome: "error", reason: "redirect_301", retryable: false });
  });

  it("a 2xx body that is not JSON is an error, not an empty result", () => {
    expect(classifyOffResponse(facts({ status: 200, json: undefined, textSample: "<html>hi</html>" }), NOW))
      .toMatchObject({ outcome: "error", reason: "not_json", retryable: false });
  });

  it("no HTTP response: timeout or network, retryable", () => {
    expect(classifyOffResponse(facts({ status: null, failure: "timeout" }), NOW)).toMatchObject({ outcome: "error", reason: "timeout", retryable: true });
    expect(classifyOffResponse(facts({ status: null }), NOW)).toMatchObject({ outcome: "error", reason: "network", retryable: true });
  });
});

describe("classifyOffResponse - results versus genuinely empty", () => {
  it("a page with products is ok", () => {
    const c = classifyOffResponse(facts({ json: { count: 3412, products: [{ _id: "1" }] } }), NOW);
    expect(c).toMatchObject({ outcome: "ok", reason: "results", total: 3412 });
    expect(c.items).toHaveLength(1);
  });

  it("an empty array with count 0 is empty (no_matches)", () => {
    expect(classifyOffResponse(facts({ json: { count: 0, products: [] } }), NOW)).toMatchObject({ outcome: "empty", reason: "no_matches" });
  });

  it("an empty array past the last page is empty (past_end)", () => {
    const c = classifyOffResponse(facts({ page: 3, pageSize: 100, json: { count: 150, products: [] } }), NOW);
    expect(c).toMatchObject({ outcome: "empty", reason: "past_end" });
  });

  it("an empty array although count says there are rows is an error (inconsistent_empty), retryable", () => {
    const c = classifyOffResponse(facts({ page: 1, pageSize: 100, json: { count: 389, products: [] } }), NOW);
    expect(c).toMatchObject({ outcome: "error", reason: "inconsistent_empty", retryable: true });
  });

  it("an empty array without count is tolerated as empty_uncounted (older test doubles)", () => {
    expect(classifyOffResponse(facts({ json: { products: [] } }), NOW)).toMatchObject({ outcome: "empty", reason: "empty_uncounted" });
  });

  it("a search body without a products array is bad_shape", () => {
    expect(classifyOffResponse(facts({ json: { status: 1 } }), NOW)).toMatchObject({ outcome: "error", reason: "bad_shape", retryable: false });
  });

  it("Search-a-licious reads hits; a timed-out empty answer is a retryable error", () => {
    expect(classifyOffResponse(facts({ host: "sal", json: { count: 1, hits: [{ code: "8901" }] } }), NOW)).toMatchObject({ outcome: "ok", reason: "results" });
    expect(classifyOffResponse(facts({ host: "sal", json: { count: 0, hits: [], timed_out: true } }), NOW))
      .toMatchObject({ outcome: "error", reason: "sal_timed_out", retryable: true });
    expect(classifyOffResponse(facts({ host: "sal", json: { errors: [{ msg: "bad" }] } }), NOW)).toMatchObject({ outcome: "error", reason: "sal_error" });
  });

  it("a product read: status 1 is found, status 0 is not_found", () => {
    expect(classifyOffResponse(facts({ kind: "read", json: { status: 1, product: { code: "8901" } } }), NOW)).toMatchObject({ outcome: "ok", reason: "found" });
    expect(classifyOffResponse(facts({ kind: "read", json: { status: 0 } }), NOW)).toMatchObject({ outcome: "empty", reason: "not_found" });
    expect(classifyOffResponse(facts({ kind: "read", json: { hello: 1 } }), NOW)).toMatchObject({ outcome: "error", reason: "bad_shape" });
  });
});

describe("parseRetryAfterMs", () => {
  it("parses seconds and HTTP dates; garbage gives undefined", () => {
    expect(parseRetryAfterMs("60", NOW)).toBe(60_000);
    expect(parseRetryAfterMs(new Date(NOW + 5_000).toUTCString(), NOW)).toBe(5_000);
    expect(parseRetryAfterMs("soon", NOW)).toBeUndefined();
    expect(parseRetryAfterMs(null, NOW)).toBeUndefined();
    expect(parseRetryAfterMs("", NOW)).toBeUndefined();
  });
});

describe("backoffDelayMs", () => {
  it("first retry waits 2-4 s, the second 4-8 s, never more than 10 s", () => {
    expect(backoffDelayMs(1, () => 0)).toBe(2000);
    expect(backoffDelayMs(1, () => 0.999)).toBeLessThan(4000);
    expect(backoffDelayMs(2, () => 0)).toBe(4000);
    expect(backoffDelayMs(2, () => 0.999)).toBeLessThan(8000);
    expect(backoffDelayMs(2, () => 0.999)).toBeGreaterThanOrEqual(4000);
    expect(backoffDelayMs(9, () => 0.999)).toBeLessThanOrEqual(10_000);
  });
});

describe("offUserAgent", () => {
  it("is an honest AppName/Version (contact) string with no personal address", () => {
    const ua = offUserAgent();
    expect(ua).toBe("FirstPledgePlatform/1.1 (+https://github.com/maitreyupatel/FirstPledgePlatform)");
    expect(ua).not.toContain("@");
    expect(ua).not.toContain("Mozilla");
    expect(ua).not.toContain("Smoothie");
  });

  it("accepts a project contact and refuses header injection", () => {
    expect(offUserAgent("ops@example.org")).toBe("FirstPledgePlatform/1.1 (ops@example.org)");
    expect(offUserAgent("bad\r\nX-Evil: 1")).toBe(offUserAgent());
    expect(offUserAgent("   ")).toBe(offUserAgent());
  });
});
