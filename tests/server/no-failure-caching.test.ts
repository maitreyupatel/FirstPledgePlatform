/**
 * Never cache a provider failure or degraded output as a verdict
 * (ai_design.md section D).
 *
 * An ingredient_analyses row is written only for a real verdict. Before, a
 * failed provider call (a rate limit, a 401, a timeout, truncated output)
 * fell back to template text and the template was cached: a good stale row
 * was overwritten by "requires manual review" and then looked fresh for 30
 * days (the #16 data-corruption path). Now:
 *  - a non-authoritative failure throws AnalysisProviderError and writes nothing;
 *  - an authoritative status (additive registry, EWG score) survives a
 *    provider failure but is not cached, because its text would be a template;
 *  - degraded output (invalid status, missing rationale) is used for the
 *    product at hand but not cached;
 *  - a rate limit or a 401 stops the run: no further provider calls;
 *  - a stale row is left alone when its refresh fails.
 */

import { describe, it, expect, vi } from "vitest";
import { AIVettingService, AnalysisProviderError } from "../../server/services/aiVettingService.js";
import { PipelineRun } from "../../server/services/pipelineRun.js";
import { RateLimitExhaustedError } from "../../server/services/providers/retry.js";

function build(impl: () => Promise<unknown>, stored: unknown = null) {
  const service = new AIVettingService("groq", undefined, undefined, undefined, false);
  const analysisService = {
    normalizeIngredientName: (n: string) => n.toLowerCase().trim(),
    getAnalysis: vi.fn().mockResolvedValue(stored),
    getAnalysesBatch: vi.fn().mockResolvedValue(new Map()),
    shouldRefreshAnalysis: (a: any) => !a || a.lastAnalyzedAt === "2026-01-01T00:00:00Z",
    upsertAnalysis: vi.fn().mockResolvedValue(undefined),
  };
  const provider = { analyzeIngredient: vi.fn(impl) };
  Object.assign(service as any, { analysisService, aiProvider: provider, sleep: vi.fn().mockResolvedValue(undefined) });
  return { service, analysisService, provider };
}

const healthy = () =>
  Promise.resolve({ status: "safe", rationale: "ok", description: "d", edgeCases: "e", confidence: 0.9 });
const fails = (status: number) => () => Promise.reject(Object.assign(new Error("boom"), { status }));
const ewgFound = (score: number | null) => ({
  searchIngredient: vi.fn().mockResolvedValue({
    found: score !== null,
    score,
    concerns: [],
    url: "https://www.ewg.org/skindeep/search/?query=x",
    name: "x",
    dataAvailability: null,
  }),
});

describe("provider failures are never cached", () => {
  it("a non-authoritative failure throws and writes nothing", async () => {
    const { service, analysisService } = build(fails(500));
    await expect(service.analyzeIngredients(["Rare Gum A"], "food", { run: new PipelineRun("t") })).rejects.toMatchObject({
      provider: true,
      kind: "transient",
      stopRun: false,
    });
    expect(analysisService.upsertAnalysis).not.toHaveBeenCalled();
  });

  it("the thrown error is an AnalysisProviderError that names the ingredient and keeps the cause", async () => {
    const boom = Object.assign(new Error("boom"), { status: 500 });
    const { service } = build(() => Promise.reject(boom));
    const err: any = await service.analyzeIngredient("Rare Gum A", "food").catch((e) => e);
    expect(err).toBeInstanceOf(AnalysisProviderError);
    expect(err.name).toBe("AnalysisProviderError");
    expect(err.ingredient).toBe("Rare Gum A");
    expect(err.cause).toBe(boom);
    expect(err.message).toMatch(/nothing cached/);
    expect(err.code).toBeUndefined();
  });

  it("a rate limit stops the run: one provider call for two ingredients, and the error carries the RATE_LIMITED code", async () => {
    const { service, provider } = build(() => Promise.reject(new RateLimitExhaustedError("Groq", 3)));
    const run = new PipelineRun("t");
    const err: any = await service.analyzeIngredients(["Rare Gum A", "Rare Gum B"], "food", { run }).catch((e) => e);
    expect(err).toMatchObject({ provider: true, stopRun: true, kind: "rate_limit", code: "RATE_LIMITED" });
    expect(provider.analyzeIngredient).toHaveBeenCalledTimes(1);
    expect(run.stoppedBy).toBe("rate_limit");
  });

  it("a 401 stops the run as provider_auth", async () => {
    const { service } = build(fails(401));
    const run = new PipelineRun("t");
    await expect(service.analyzeIngredients(["Rare Gum A"], "food", { run })).rejects.toMatchObject({ stopRun: true });
    expect(run.stoppedBy).toBe("provider_auth");
  });

  it("after a stop, the next fresh analysis of the same run is refused WITHOUT a provider call", async () => {
    const { service, provider, analysisService } = build(() => Promise.reject(new RateLimitExhaustedError("Groq", 3)));
    const run = new PipelineRun("t");
    await service.analyzeIngredient("Rare Gum A", "food", { run }).catch(() => undefined);

    const err: any = await service.analyzeIngredient("Rare Gum B", "food", { run }).catch((e) => e);

    expect(err).toMatchObject({ provider: true, stopRun: true, kind: "run_stopped_rate_limit" });
    expect(provider.analyzeIngredient).toHaveBeenCalledTimes(1);
    expect(analysisService.upsertAnalysis).not.toHaveBeenCalled();
  });

  it("a stopped run still serves cache hits and generic declarations", async () => {
    const stored = { name: "rare gum a", status: "safe", rationale: "r", description: "d", edgeCases: "e", sourceUrl: "", confidence: 0.9, productType: "food", lastAnalyzedAt: new Date().toISOString() };
    const { service, analysisService, provider } = build(healthy);
    analysisService.getAnalysesBatch.mockResolvedValue(new Map([["rare gum a", stored]]));
    const run = new PipelineRun("t");
    run.stop("rate_limit");

    const out = await service.analyzeIngredients(["Rare Gum A", "Natural Flavouring Substances"], "food", { run });

    expect(out).toHaveLength(2);
    expect(provider.analyzeIngredient).not.toHaveBeenCalled();
    expect(run.counts).toMatchObject({ cacheHits: 1, generic: 1, fresh: 0 });
  });

  it("a deadline stop does not take the provider away", async () => {
    const { service, provider } = build(healthy);
    const run = new PipelineRun("t");
    run.stop("deadline");
    await service.analyzeIngredients(["Rare Gum A"], "food", { run });
    expect(provider.analyzeIngredient).toHaveBeenCalledTimes(1);
  });

  it("three transient failures in a row take the provider away for the rest of the run", async () => {
    const { service, provider } = build(fails(500));
    const run = new PipelineRun("t");
    for (const name of ["Rare Gum A", "Rare Gum B"]) {
      await expect(service.analyzeIngredient(name, "food", { run })).rejects.toMatchObject({ stopRun: false });
    }
    await expect(service.analyzeIngredient("Rare Gum C", "food", { run })).rejects.toMatchObject({ stopRun: true });
    expect(run.stoppedBy).toBe("provider_unavailable");
    await expect(service.analyzeIngredient("Rare Gum D", "food", { run })).rejects.toMatchObject({ kind: "run_stopped_provider_unavailable" });
    expect(provider.analyzeIngredient).toHaveBeenCalledTimes(3);
  });

  it("no provider configured: a non-authoritative ingredient throws not_configured and the run records the layer as off", async () => {
    const { service, analysisService } = build(healthy);
    (service as any).aiProvider = null;
    const run = new PipelineRun("t");
    await expect(service.analyzeIngredient("Rare Gum A", "food", { run })).rejects.toMatchObject({ kind: "not_configured", stopRun: false });
    expect(analysisService.upsertAnalysis).not.toHaveBeenCalled();
    expect(run.toJSON().layers.provider.off).toBe(true);
  });
});

describe("an authoritative status survives a provider failure, uncached", () => {
  it("food: a registry status is returned with its template text and is not cached", async () => {
    const { service, analysisService } = build(fails(503));
    const run = new PipelineRun("t");
    const [a] = await service.analyzeIngredients(["Acidity Regulator (INS 330)"], "food", { run });
    expect(a.status).toBe("safe"); // registry e330 Citric Acid
    expect(a.confidence).toBe(0.85);
    expect(analysisService.upsertAnalysis).not.toHaveBeenCalled();
    expect(run.counts.notCached).toBe(1);
  });

  it("food: the same without any provider configured", async () => {
    const { service, analysisService } = build(healthy);
    (service as any).aiProvider = null;
    const [a] = await service.analyzeIngredients(["Acidity Regulator (INS 330)"], "food");
    expect(a.status).toBe("safe");
    expect(analysisService.upsertAnalysis).not.toHaveBeenCalled();
  });

  it("cosmetic: an EWG score survives a provider failure but is not cached", async () => {
    const { service, analysisService } = build(fails(503));
    (service as any).ewgService = ewgFound(3);
    const run = new PipelineRun("t");
    const result = await service.analyzeIngredient("Testol", "cosmetic", { run });
    expect(result.status).toBe("safe"); // EWG 3
    expect(result.confidence).toBe(0.9);
    expect(result.ewgScore).toBe(3);
    expect(analysisService.upsertAnalysis).not.toHaveBeenCalled();
    expect(run.counts.notCached).toBe(1);
  });

  it("cosmetic: found-but-scoreless EWG is NOT authoritative, so a failure throws", async () => {
    const { service, analysisService } = build(fails(503));
    (service as any).ewgService = { searchIngredient: vi.fn().mockResolvedValue({ found: true, score: null, concerns: [], url: "u", name: "x", dataAvailability: null }) };
    await expect(service.analyzeIngredient("Testol", "cosmetic")).rejects.toMatchObject({ provider: true });
    expect(analysisService.upsertAnalysis).not.toHaveBeenCalled();
  });

  it("a rate limit on an authoritative ingredient still stops the run, and the next ingredient is refused", async () => {
    const { service, provider } = build(() => Promise.reject(new RateLimitExhaustedError("Groq", 3)));
    const run = new PipelineRun("t");
    const [a] = await service.analyzeIngredients(["Acidity Regulator (INS 330)"], "food", { run });
    expect(a.status).toBe("safe");
    expect(run.stoppedBy).toBe("rate_limit");
    await expect(service.analyzeIngredients(["Rare Gum A"], "food", { run })).rejects.toMatchObject({ stopRun: true });
    expect(provider.analyzeIngredient).toHaveBeenCalledTimes(1);
  });
});

describe("degraded output is used but not cached", () => {
  it("a coerced answer is returned for the product at hand and never written", async () => {
    const { service, analysisService } = build(() =>
      Promise.resolve({ status: "caution", rationale: "Rare Gum A requires review.", description: "d", edgeCases: "e", confidence: 0.3, degraded: true }),
    );
    const run = new PipelineRun("t");
    const [a] = await service.analyzeIngredients(["Rare Gum A"], "food", { run });
    expect(a.confidence).toBe(0.3);
    expect(analysisService.upsertAnalysis).not.toHaveBeenCalled();
    expect(run.counts).toMatchObject({ degraded: 1, notCached: 1 });
  });

  it("a registry-backed degraded answer keeps the registry status at 0.85 and is not cached either", async () => {
    const { service, analysisService } = build(() =>
      Promise.resolve({ status: "caution", rationale: "r", description: "d", edgeCases: "e", confidence: 0.3, degraded: true }),
    );
    const [a] = await service.analyzeIngredients(["Acidity Regulator (INS 330)"], "food");
    expect(a.status).toBe("safe");
    expect(a.confidence).toBe(0.85);
    expect(analysisService.upsertAnalysis).not.toHaveBeenCalled();
  });
});

describe("a failed refresh leaves the stale row alone", () => {
  const stale = {
    name: "rare gum a",
    status: "safe",
    rationale: "r",
    description: "d",
    edgeCases: "e",
    sourceUrl: "",
    confidence: 0.9,
    productType: "food",
    lastAnalyzedAt: "2026-01-01T00:00:00Z",
  };

  it("analyzeIngredient: the provider fails, nothing is written", async () => {
    const { service, analysisService } = build(fails(500), stale);
    await expect(service.analyzeIngredient("Rare Gum A", "food")).rejects.toMatchObject({ provider: true });
    expect(analysisService.upsertAnalysis).not.toHaveBeenCalled();
  });
});

describe("a healthy answer is cached exactly once", () => {
  it("two spellings of one ingredient cost one provider call and one write", async () => {
    const { service, analysisService, provider } = build(healthy);
    await service.analyzeIngredients(["Rare Gum A", "rare gum a"], "food");
    expect(analysisService.upsertAnalysis).toHaveBeenCalledTimes(1);
    expect(provider.analyzeIngredient).toHaveBeenCalledTimes(1);
  });

  it("the verdict, its usage and the model are recorded on the run", async () => {
    const { service } = build(() =>
      Promise.resolve({
        status: "safe",
        rationale: "ok",
        description: "d",
        edgeCases: "e",
        confidence: 0.9,
        usage: { model: "openai/gpt-oss-120b", prompt: 700, completion: 900, reasoning: 400 },
      }),
    );
    const run = new PipelineRun("t");
    await service.analyzeIngredients(["Rare Gum A"], "food", { run });
    const t = run.toJSON();
    expect(t.counts.fresh).toBe(1);
    expect(t.layers.provider).toMatchObject({ calls: 1, ok: 1 });
    expect(t.models).toEqual({ "openai/gpt-oss-120b": 1 });
    expect(t.tokens).toMatchObject({ prompt: 700, completion: 900, reasoning: 400, maxTotalPerCall: 1600 });
  });

  it("concurrent analyses of one ingredient are coalesced and counted", async () => {
    const { service, provider } = build(healthy);
    const run = new PipelineRun("t");
    await Promise.all([
      service.analyzeIngredient("Rare Gum A", "food", { run }),
      service.analyzeIngredient("rare gum a", "food", { run }),
    ]);
    expect(provider.analyzeIngredient).toHaveBeenCalledTimes(1);
    expect(run.counts.coalesced).toBe(1);
  });
});

describe("what a failed provider call leaves in the telemetry", () => {
  it("the error kind, a layer failure, a fallback and no message text", async () => {
    const { service } = build(() => Promise.reject(Object.assign(new Error("secret body text https://x.example/?key=abc"), { status: 500 })));
    const run = new PipelineRun("t");
    await service.analyzeIngredient("Rare Gum A", "food", { run }).catch(() => undefined);
    const t = run.toJSON();
    expect(t.providerErrors.transient).toBe(1);
    expect(t.layers.provider).toMatchObject({ calls: 1, failures: 1, fallbacks: 1 });
    expect(JSON.stringify(t)).not.toContain("secret body text");
    expect(JSON.stringify(t)).not.toContain("key=abc");
  });
});
