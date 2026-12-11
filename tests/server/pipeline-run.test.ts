/**
 * Per-run pipeline bookkeeping (ai_design.md section B1/B2): one PipelineRun
 * per cron run or request, passed down the call chain. A fatal answer from a
 * layer disables it for the rest of the run; three transient failures in a
 * row do the same; provider auth, gone models and rate limits stop the run.
 * Pure: no I/O, no network.
 */
import { describe, it, expect } from "vitest";
import {
  PipelineRun,
  OPEN_GATE,
  classifyHttp,
  classifyProviderError,
  reasonCode,
  statusOf,
  TRANSIENT_LIMIT,
} from "../../server/services/pipelineRun.js";

describe("PipelineRun stickiness", () => {
  it("disables a layer for the rest of the run after the first fatal answer", () => {
    const run = new PipelineRun("t", 0);
    run.report("cse", classifyHttp("cse", 400).outcome, { status: 400, reason: classifyHttp("cse", 400).reason });
    expect(run.allows("cse")).toBe(false);
    expect(run.toJSON(1).layers.cse.disabled).toEqual({ reason: "http_400", status: 400, afterCalls: 1 });
  });

  it("needs TRANSIENT_LIMIT transient failures in a row; a success resets the streak", () => {
    const run = new PipelineRun("t", 0);
    run.report("pubchem", "transient");
    run.report("pubchem", "ok");
    run.report("pubchem", "transient");
    expect(run.allows("pubchem")).toBe(true);
    for (let i = 1; i < TRANSIENT_LIMIT; i++) run.report("pubchem", "transient");
    expect(run.allows("pubchem")).toBe(false);
    expect(run.toJSON(1).layers.pubchem.disabled?.reason).toBe("repeated_transient");
  });

  it("a miss also resets the transient streak", () => {
    const run = new PipelineRun("t", 0);
    run.report("wikipedia", "transient");
    run.report("wikipedia", "transient");
    run.report("wikipedia", "miss");
    run.report("wikipedia", "transient");
    expect(run.allows("wikipedia")).toBe(true);
  });

  it("a rate limit disables the layer at once, like a fatal answer", () => {
    const run = new PipelineRun("t", 0);
    run.report("cse", "rate_limited", { status: 429, reason: "http_429" });
    expect(run.allows("cse")).toBe(false);
    expect(run.toJSON(1).layers.cse.disabled).toEqual({ reason: "http_429", status: 429, afterCalls: 1 });
  });

  it("keeps the FIRST disable reason", () => {
    const run = new PipelineRun("t", 0);
    run.report("ewg", "fatal", { status: 403, reason: "cf_challenge" });
    run.report("ewg", "fatal", { status: 401, reason: "http_401" });
    expect(run.toJSON(1).layers.ewg.disabled).toEqual({ reason: "cf_challenge", status: 403, afterCalls: 1 });
  });

  it("counts calls, ok, miss and failures per layer", () => {
    const run = new PipelineRun("t", 0);
    run.report("cse", "ok");
    run.report("cse", "miss");
    run.report("cse", "transient");
    run.skip("cse");
    run.fallback("cse");
    expect(run.toJSON(1).layers.cse).toEqual({
      calls: 3, ok: 1, miss: 1, failures: 1, skipped: 1, fallbacks: 1, off: false, disabled: null,
    });
  });

  it("a layer that is switched off is never allowed and is reported as off", () => {
    const run = new PipelineRun("t", 0);
    run.markOff("ewg");
    expect(run.allows("ewg")).toBe(false);
    expect(run.toJSON(1).layers.ewg.off).toBe(true);
  });
});

describe("classification", () => {
  it("treats 404 as a miss for name lookups but as fatal for CSE", () => {
    expect(classifyHttp("pubchem", 404).outcome).toBe("miss");
    expect(classifyHttp("wikipedia", 400).outcome).toBe("miss");
    expect(classifyHttp("cse", 404).outcome).toBe("fatal");
    expect(classifyHttp("cse", 400)).toEqual({ outcome: "fatal", reason: "http_400" });
    expect(classifyHttp("ewg", 403, { cfChallenge: true })).toEqual({ outcome: "fatal", reason: "cf_challenge" });
  });

  it("maps the other statuses", () => {
    expect(classifyHttp("cse", 429)).toEqual({ outcome: "rate_limited", reason: "http_429" });
    expect(classifyHttp("cse", 503)).toEqual({ outcome: "transient", reason: "http_5xx" });
    expect(classifyHttp("cse", 401)).toEqual({ outcome: "fatal", reason: "http_401" });
    expect(classifyHttp("cse", 403)).toEqual({ outcome: "fatal", reason: "http_403" });
    expect(classifyHttp("cse", 200)).toEqual({ outcome: "ok", reason: "ok" });
    expect(classifyHttp("cse", 200, { hasData: false })).toEqual({ outcome: "miss", reason: "ok" });
    expect(classifyHttp("cse", 418)).toEqual({ outcome: "transient", reason: "http_other" });
  });

  it("reads a numeric status off an error, nothing else", () => {
    expect(statusOf({ status: 401 })).toBe(401);
    expect(statusOf({ status: "401" })).toBeNull();
    expect(statusOf(null)).toBeNull();
    expect(statusOf(undefined)).toBeNull();
  });

  it("stops the run on provider auth, gone models and rate limits; the first reason wins", () => {
    expect(classifyProviderError({ status: 401 }).stop).toBe("provider_auth");
    expect(classifyProviderError({ status: 403 }).kind).toBe("auth");
    expect(classifyProviderError({ code: "RATE_LIMITED", status: 429 }).stop).toBe("rate_limit");
    expect(classifyProviderError({ status: 429 }).kind).toBe("rate_limit");
    expect(classifyProviderError({ allModelsGone: true }).stop).toBe("provider_gone");
    expect(classifyProviderError({ invalidOutput: true }).stop).toBeNull();
    const run = new PipelineRun("t", 0);
    run.stop("provider_auth");
    run.stop("deadline");
    expect(run.stoppedBy).toBe("provider_auth");
    expect(run.allows("provider")).toBe(false);
  });

  it("classifies truncation, invalid output and anything else as transient (no stop)", () => {
    expect(classifyProviderError({ truncated: true })).toEqual({ kind: "truncated", outcome: "transient", stop: null });
    expect(classifyProviderError({ invalidOutput: true })).toEqual({ kind: "invalid_output", outcome: "transient", stop: null });
    expect(classifyProviderError(new Error("socket hang up"))).toEqual({ kind: "transient", outcome: "transient", stop: null });
    expect(classifyProviderError(undefined)).toEqual({ kind: "transient", outcome: "transient", stop: null });
  });

  it("a deadline stop does not take the provider away", () => {
    const run = new PipelineRun("t", 0);
    run.stop("deadline");
    expect(run.stopped).toBe(true);
    expect(run.allows("provider")).toBe(true);
  });
});

describe("telemetry hygiene", () => {
  it("never puts a message or URL into telemetry", () => {
    expect(reasonCode("https://www.googleapis.com/customsearch/v1?key=SECRET", "x")).toBe("x");
    const run = new PipelineRun("t", 0);
    run.report("cse", "fatal", { status: 400, reason: "API key not valid. key=SECRET" });
    expect(JSON.stringify(run.toJSON(1))).not.toMatch(/key=|SECRET|http/);
  });

  it("keeps short lowercase codes and falls back for anything else", () => {
    expect(reasonCode("http_400", "x")).toBe("http_400");
    expect(reasonCode("Timeout", "x")).toBe("timeout");
    expect(reasonCode(undefined, "fallback")).toBe("fallback");
    expect(reasonCode("a".repeat(41), "fallback")).toBe("fallback");
  });

  it("serialises to a small, versioned object", () => {
    const run = new PipelineRun("daily-ingest", 1000);
    run.counts.fresh = 3;
    run.addUsage({ model: "openai/gpt-oss-120b", prompt: 700, completion: 900, reasoning: 400 });
    const json = run.toJSON(3500);
    expect(json.version).toBe(1);
    expect(json.job).toBe("daily-ingest");
    expect(json.elapsedMs).toBe(2500);
    expect(json.stoppedBy).toBeNull();
    expect(Object.keys(json.layers).sort()).toEqual(["cse", "ewg", "provider", "pubchem", "wikipedia"]);
    expect(JSON.stringify(json).length).toBeLessThan(5000);
  });

  it("survives JSON.stringify calling toJSON with the property key", () => {
    const run = new PipelineRun("t", 0);
    const text = JSON.stringify({ pipeline: run });
    expect(JSON.parse(text).pipeline.version).toBe(1);
    expect(typeof JSON.parse(text).pipeline.elapsedMs).toBe("number");
  });
});

describe("usage and counters", () => {
  it("sums tokens, tracks the largest call and counts calls per model", () => {
    const run = new PipelineRun("t", 0);
    run.addUsage({ model: "m1", prompt: 700, completion: 900, reasoning: 400 });
    run.addUsage({ model: "m1", prompt: 100, completion: 200 });
    run.addUsage({ model: "m2", prompt: 1, completion: 1 });
    run.addUsage(undefined);
    expect(run.tokens).toEqual({ prompt: 801, completion: 1101, reasoning: 400, maxTotalPerCall: 1600 });
    expect(run.models).toEqual({ m1: 2, m2: 1 });
  });

  it("ignores garbage token counts", () => {
    const run = new PipelineRun("t", 0);
    run.addUsage({ model: "m", prompt: Number.NaN, completion: 5 });
    expect(run.tokens.prompt).toBe(0);
    expect(run.tokens.completion).toBe(5);
  });

  it("caps lock challenges at 20", () => {
    const run = new PipelineRun("t", 0);
    for (let i = 0; i < 25; i++) {
      run.recordLock("kept", "x" + i, "food", { status: "safe", confidence: 0.9 }, { status: "caution", confidence: 0.7 });
    }
    expect(run.lock.kept).toBe(25);
    expect(run.lock.challenges.length).toBe(20);
  });

  it("caps flagged INS codes at 20 and counts citation kinds", () => {
    const run = new PipelineRun("t", 0);
    const flagged: string[] = [];
    for (let i = 0; i < 30; i++) flagged.push("c" + i);
    run.recordIns("n", { kept: 1, replaced: 2, stripped: 3, flagged });
    expect(run.ins).toMatchObject({ kept: 1, replaced: 2, stripped: 3 });
    expect(run.ins.flagged.length).toBe(20);
    run.recordCitation("search");
    run.recordCitation("search");
    run.recordCitation("regulatory");
    expect(run.citations).toEqual({ search: 2, regulatory: 1 });
  });
});

describe("OPEN_GATE", () => {
  it("is inert: every layer allowed, nothing recorded, never throws", () => {
    expect(OPEN_GATE.allows("cse")).toBe(true);
    OPEN_GATE.report("cse", "fatal", { status: 400 });
    OPEN_GATE.skip("cse");
    OPEN_GATE.fallback("cse");
    OPEN_GATE.markOff("cse");
    expect(OPEN_GATE.allows("cse")).toBe(true);
  });
});
