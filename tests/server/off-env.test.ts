/**
 * Environment switches for Open Food Facts access (OFF_CONTACT, OFF_SAL_FALLBACK).
 * The function lives in offHttp.ts, not openFoodFactsService.ts, because the
 * cron route tests replace the whole service module with a mock that exports
 * only the class.
 */
import { describe, it, expect } from "vitest";
import { offServiceOptionsFromEnv, offUserAgent } from "../../server/services/offHttp";

describe("offServiceOptionsFromEnv", () => {
  it("defaults: no contact, the Search-a-licious fallback is on", () => {
    expect(offServiceOptionsFromEnv({})).toEqual({ contact: undefined, salFallback: true });
  });

  it("OFF_SAL_FALLBACK=false is the kill switch; any other value leaves the fallback on", () => {
    expect(offServiceOptionsFromEnv({ OFF_SAL_FALLBACK: "false" }).salFallback).toBe(false);
    expect(offServiceOptionsFromEnv({ OFF_SAL_FALLBACK: "true" }).salFallback).toBe(true);
    expect(offServiceOptionsFromEnv({ OFF_SAL_FALLBACK: "" }).salFallback).toBe(true);
  });

  it("OFF_CONTACT reaches the User-Agent only when it is a safe single token", () => {
    const ok = offServiceOptionsFromEnv({ OFF_CONTACT: "ops@example.org" });
    expect(offUserAgent(ok.contact)).toBe("FirstPledgePlatform/1.1 (ops@example.org)");
    const bad = offServiceOptionsFromEnv({ OFF_CONTACT: "x y\r\nHost: evil" });
    expect(offUserAgent(bad.contact)).toBe(offUserAgent());
  });

  it("never turns OFF account credentials into options (anonymous access only)", () => {
    const opts = offServiceOptionsFromEnv({ OFF_USER_ID: "someone", OFF_PASSWORD: "hunter2-not-a-real-secret" });
    expect(Object.keys(opts).sort()).toEqual(["contact", "salFallback"]);
    expect(JSON.stringify(opts)).not.toContain("hunter2");
  });
});
