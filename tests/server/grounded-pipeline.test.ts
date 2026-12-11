/**
 * Grounded-analysis pipeline tests.
 * Invariants:
 *  1. INS-notation additives (Indian labels) resolve in the local registry —
 *     "Acidity Regulator (INS 296)" is Malic Acid, never a model guess
 *  2. Registry identities are injected into AI prompts as authoritative facts
 *  3. No grounded (Compound) path: an ingredient the registry / EWG cannot
 *     settle takes the plain provider call, and nothing requests the Groq REST
 *     endpoint (groq/compound-mini was decommissioned 2026-09-21)
 *  4. No second-opinion pass: a banned or low-confidence AI verdict is kept
 *     and cached exactly as the provider gave it
 *  5. Opt-in batch analysis performs ONE model call for all uncached items
 *     while preserving registry status precedence
 *  6. FoodSafetyService is registry-only whatever keys the service was given
 *     (deleting Compound alone used to switch its own CSE fallback on)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { FoodSafetyService } from "../../server/services/foodSafetyService.js";
import { AIVettingService } from "../../server/services/aiVettingService.js";
import { PipelineRun } from "../../server/services/pipelineRun.js";

const { createMock } = vi.hoisted(() => ({ createMock: vi.fn() }));
vi.mock("groq-sdk", () => ({
  APIConnectionError: class APIConnectionError extends Error {},
  default: class MockGroq {
    chat = { completions: { create: createMock } };
    constructor(_opts: unknown) {}
  },
}));

import { GroqProvider } from "../../server/services/providers/groqProvider.js";

// ── 1. INS notation resolves in the registry ─────────────────────────────────

describe("FoodSafetyService — INS number grounding", () => {
  const service = new FoodSafetyService(); // no API keys → registry only

  it.each([
    ["Acidity Regulator (INS 296)", "Malic Acid", "safe"],
    ["Acidity Regulator (INS 334)", "Tartaric Acid (L(+)-)", "safe"],
    ["Mineral Salt (INS 340)", "Potassium Phosphates", "safe"],
    ["Flavour Enhancer (INS 627)", "Disodium Guanylate", "safe"],
    ["Thickener (INS 1442)", "Hydroxypropyl Distarch Phosphate", "safe"],
    ["Colour (INS 102)", "Tartrazine", "caution"],
  ])("resolves %s → %s (%s)", async (label, expectedName, expectedStatus) => {
    const data = await service.lookupFoodIngredient(label);
    expect(data.found).toBe(true);
    expect(data.name).toBe(expectedName);
    expect(data.status).toBe(expectedStatus);
  });

  it("still resolves classic E-number notation", async () => {
    const data = await service.lookupFoodIngredient("tartrazine (E102)");
    expect(data.found).toBe(true);
    expect(data.name).toBe("Tartrazine");
  });

  it("returns not-found for genuinely unknown ingredients without network", async () => {
    const data = await service.lookupFoodIngredient("mystery himalayan herb");
    expect(data.found).toBe(false);
  });

  it("does NOT mistake vitamin dosages for additive codes", async () => {
    // "Vitamin E 400 IU" must not resolve to E400 (Alginic Acid)
    const data = await service.lookupFoodIngredient("Vitamin E 400 IU");
    expect(data.name).not.toBe("Alginic Acid");
    expect(data.found).toBe(false);
  });

  it("does NOT resolve partial names to longer registry entries", async () => {
    // "Cellulose" must not match "Carboxymethyl Cellulose (CMC)"
    const data = await service.lookupFoodIngredient("Cellulose");
    expect(data.found).toBe(false);
  });
});

// ── Parser must deliver INS codes to the registry ────────────────────────────

describe("parseIngredients — additive codes survive parenthesis stripping", () => {
  it("keeps INS codes from parenthetical notation", async () => {
    const { parseIngredients } = await import("../../server/utils/ingredientParser.js");
    const service = new FoodSafetyService();

    const parsed = parseIngredients("Potato, Acidity Regulator (INS 296), raising agents (E503, E500)");
    // The INS/E codes must survive parsing…
    expect(parsed.some((p) => /ins[-\s]?296/i.test(p))).toBe(true);
    expect(parsed.some((p) => /e[-\s]?503/i.test(p))).toBe(true);
    expect(parsed.some((p) => /e[-\s]?500/i.test(p))).toBe(true);

    // …and resolve in the registry end to end
    const insEntry = parsed.find((p) => /ins[-\s]?296/i.test(p))!;
    const data = await service.lookupFoodIngredient(insEntry);
    expect(data.found).toBe(true);
    expect(data.name).toBe("Malic Acid");
  });

  it("still strips non-additive parentheticals", async () => {
    const { parseIngredients } = await import("../../server/utils/ingredientParser.js");
    const parsed = parseIngredients("Instant coffee (water, coffee), sugar");
    expect(parsed).toEqual(["Instant coffee", "sugar"]);
  });
});

// ── Shared fixture ───────────────────────────────────────────────────────────

function buildService() {
  // No API key → no real provider/compound; we inject fakes.
  const service = new AIVettingService("groq", undefined, undefined, undefined, false);

  const fakeAnalysisService = {
    normalizeIngredientName: (n: string) => n.toLowerCase().trim(),
    getAnalysis: vi.fn().mockResolvedValue(null),
    getAnalysesBatch: vi.fn().mockResolvedValue(new Map()),
    shouldRefreshAnalysis: (a: any) => !a,
    upsertAnalysis: vi.fn().mockResolvedValue(undefined),
  };

  const fakeProvider = {
    analyzeIngredient: vi.fn().mockResolvedValue({
      status: "safe",
      rationale: "ai rationale",
      description: "d",
      edgeCases: "e",
      confidence: 0.9,
    }),
  };

  (service as any).analysisService = fakeAnalysisService;
  (service as any).aiProvider = fakeProvider;
  (service as any).sleep = vi.fn().mockResolvedValue(undefined);

  return { service, fakeAnalysisService, fakeProvider };
}

// ── 2. Registry identity injected into prompts ───────────────────────────────

describe("registry identity injection", () => {
  it("passes the verified additive identity to the AI as an authoritative source", async () => {
    const { service, fakeProvider } = buildService();

    const result = await service.analyzeIngredient("Acidity Regulator (INS 334)", "food");

    expect(fakeProvider.analyzeIngredient).toHaveBeenCalledTimes(1);
    const researchArg = fakeProvider.analyzeIngredient.mock.calls[0][2];
    expect(researchArg.length).toBeGreaterThan(0);
    expect(researchArg[0].title).toContain("VERIFIED ADDITIVE IDENTITY");
    expect(researchArg[0].title).toContain("Tartaric Acid");
    // Registry status takes precedence over the AI status
    expect(result.status).toBe("safe");
  });
});

// ── Production wiring: a service built with a key (SDK and fetch stubbed) ────

/**
 * A service built the way production builds it: with a Groq key (the SDK is
 * mocked above). Only the cache and the pacing sleep are faked, so every
 * request the pipeline makes lands on `createMock` (the plain model call) or
 * on the fetch stub (everything else). Nothing here touches the network.
 */
function buildKeyedService(googleKeys = false) {
  const fetchMock = vi.fn(async (_url: unknown, _init?: unknown) => ({
    ok: false,
    status: 503,
    json: async () => ({}),
    text: async () => "",
  }));
  vi.stubGlobal("fetch", fetchMock);

  const service = new AIVettingService(
    "groq",
    "fake-key",
    googleKeys ? "fake-google-key" : undefined,
    googleKeys ? "fake-cx" : undefined,
    false,
  );
  const fakeAnalysisService = {
    normalizeIngredientName: (n: string) => n.toLowerCase().trim(),
    getAnalysis: vi.fn().mockResolvedValue(null),
    getAnalysesBatch: vi.fn().mockResolvedValue(new Map()),
    shouldRefreshAnalysis: (a: any) => !a,
    upsertAnalysis: vi.fn().mockResolvedValue(undefined),
  };
  (service as any).analysisService = fakeAnalysisService;
  (service as any).sleep = vi.fn().mockResolvedValue(undefined);
  return { service, fakeAnalysisService, fetchMock };
}

/** Requests to the Groq REST endpoint: only the removed Compound client made them. */
const groqRestRequests = (fetchMock: { mock: { calls: unknown[][] } }) =>
  fetchMock.mock.calls.filter(([url]) => String(url).includes("api.groq.com"));

const plainVerdict = (over: Record<string, unknown> = {}) => ({
  choices: [
    {
      message: {
        content: JSON.stringify({
          status: "caution",
          rationale: "plain rationale",
          description: "d",
          edgeCases: "e",
          confidence: 0.8,
          ...over,
        }),
      },
    },
  ],
});

// ── 3. No grounded path: the plain provider call is the only AI call ─────────

describe("registry-miss ingredients take the plain provider call only", () => {
  beforeEach(() => {
    createMock.mockReset();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("food: ONE plain model call and no request to the Groq REST (Compound) endpoint", async () => {
    const { service, fakeAnalysisService, fetchMock } = buildKeyedService();
    createMock.mockResolvedValue(plainVerdict());

    const result = await service.analyzeIngredient("mystery himalayan herb", "food");

    expect(createMock).toHaveBeenCalledTimes(1);
    expect(String(createMock.mock.calls[0][0].model)).not.toMatch(/compound/i);
    expect(groqRestRequests(fetchMock)).toHaveLength(0);
    expect(result.rationale).toBe("plain rationale");
    expect(fakeAnalysisService.upsertAnalysis).toHaveBeenCalledTimes(1);
  });

  it("cosmetic: ONE plain model call and no request to the Groq REST (Compound) endpoint", async () => {
    const { service, fakeAnalysisService, fetchMock } = buildKeyedService();
    createMock.mockResolvedValue(plainVerdict());

    const result = await service.analyzeIngredient("mystery himalayan herb", "cosmetic");

    expect(createMock).toHaveBeenCalledTimes(1);
    expect(String(createMock.mock.calls[0][0].model)).not.toMatch(/compound/i);
    expect(groqRestRequests(fetchMock)).toHaveLength(0);
    expect(result.rationale).toBe("plain rationale");
    expect(fakeAnalysisService.upsertAnalysis).toHaveBeenCalledTimes(1);
  });
});

// ── 4. No second-opinion pass ────────────────────────────────────────────────

describe("no second-opinion pass (applyVerification removed)", () => {
  beforeEach(() => {
    createMock.mockReset();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([["food"], ["cosmetic"]] as const)(
    "%s: a banned, low-confidence verdict is returned and cached exactly as the provider gave it",
    async (productType) => {
      const { service, fakeAnalysisService, fetchMock } = buildKeyedService();
      createMock.mockResolvedValue(plainVerdict({ status: "banned", confidence: 0.5 }));

      const result = await service.analyzeIngredient("mystery himalayan herb", productType);

      expect(createMock).toHaveBeenCalledTimes(1);
      expect(groqRestRequests(fetchMock)).toHaveLength(0);
      expect(result.status).toBe("banned");
      expect(result.confidence).toBe(0.5);
      // No "[Independent search-grounded review ... flagged for manual review]" suffix
      expect(result.edgeCases).toBe("e");
      const cached = fakeAnalysisService.upsertAnalysis.mock.calls[0][2];
      expect(cached.status).toBe("banned");
      expect(cached.confidence).toBe(0.5);
    },
  );
});

// ── 5. Batch analysis ────────────────────────────────────────────────────────

describe("batch analysis (BATCH_ANALYSIS=true)", () => {
  beforeEach(() => {
    createMock.mockReset();
    process.env.BATCH_ANALYSIS = "true";
  });
  afterEach(() => {
    delete process.env.BATCH_ANALYSIS;
    vi.unstubAllGlobals();
  });

  function batchResponse(names: string[]) {
    return {
      choices: [
        {
          message: {
            content: JSON.stringify({
              results: names.map((n) => ({
                name: n,
                status: "safe",
                rationale: `${n} batch rationale`,
                description: "d1\nd2\nd3",
                edgeCases: "none",
                confidence: 0.8,
              })),
            }),
          },
        },
      ],
    };
  }

  it("analyzes all uncached ingredients in ONE model call with registry precedence intact", async () => {
    const { service, fakeAnalysisService } = buildService();
    (service as any).aiProvider = new GroqProvider("fake-key"); // real provider, mocked SDK

    const names = ["Acidity Regulator (INS 296)", "Mineral Salt (INS 340)", "mystery herb one", "mystery herb two"];
    createMock.mockResolvedValue(batchResponse(names));

    const results = await service.analyzeIngredients(names, "food");

    expect(createMock).toHaveBeenCalledTimes(1); // ONE call for four ingredients
    expect(results).toHaveLength(4);
    // Registry entries keep authoritative status + boosted confidence
    expect(results[0].status).toBe("safe");
    expect(results[0].confidence).toBe(0.85);
    // Every ingredient was cached
    expect(fakeAnalysisService.upsertAnalysis).toHaveBeenCalledTimes(4);
  });

  it("falls back to sequential analysis when the batch shape is wrong", async () => {
    const { service } = buildService();
    (service as any).aiProvider = new GroqProvider("fake-key");

    const names = ["a-one", "b-two", "c-three", "d-four"];
    // First call: malformed batch (1 result for 4 items) → throws inside batch.
    // Subsequent calls: valid single-ingredient responses for the fallback.
    createMock
      .mockResolvedValueOnce(batchResponse(["only-one"]))
      .mockResolvedValue({
        choices: [
          {
            message: {
              content: JSON.stringify({ status: "caution", rationale: "seq", description: "d", edgeCases: "e", confidence: 0.7 }),
            },
          },
        ],
      });

    const results = await service.analyzeIngredients(names, "food");

    expect(results).toHaveLength(4);
    // 1 failed batch call + 4 sequential calls
    expect(createMock).toHaveBeenCalledTimes(5);
    expect(results.every((r) => r.status === "caution")).toBe(true);
  });

  it("throws cleanly when the deadline is exhausted before a fresh analysis", async () => {
    const { service, fakeProvider } = buildService();
    await expect(
      service.analyzeIngredients(["uncached-thing-one", "uncached-thing-two"], "food", {
        deadlineAt: Date.now() - 1000,
      })
    ).rejects.toThrow(/deadline/i);
    expect(fakeProvider.analyzeIngredient).not.toHaveBeenCalled();
  });

  it("does not batch below the threshold", async () => {
    const { service } = buildService();
    (service as any).aiProvider = new GroqProvider("fake-key");

    createMock.mockResolvedValue({
      choices: [
        { message: { content: JSON.stringify({ status: "safe", rationale: "r", description: "d", edgeCases: "e", confidence: 0.9 }) } },
      ],
    });

    await service.analyzeIngredients(["one-thing", "two-thing"], "food");
    // 2 sequential calls, no batch attempt
    expect(createMock).toHaveBeenCalledTimes(2);
  });

  it("applies no verification pass to a banned, low-confidence batch item", async () => {
    const { service, fakeAnalysisService, fetchMock } = buildKeyedService();
    const names = ["mystery herb one", "mystery herb two", "mystery herb three", "mystery herb four"];
    createMock.mockResolvedValue({
      choices: [
        {
          message: {
            content: JSON.stringify({
              results: names.map((n, i) => ({
                name: n,
                status: i === 0 ? "banned" : "safe",
                rationale: `${n} batch rationale`,
                description: "d",
                edgeCases: "none",
                confidence: i === 0 ? 0.5 : 0.9,
              })),
            }),
          },
        },
      ],
    });

    const results = await service.analyzeIngredients(names, "food");

    expect(createMock).toHaveBeenCalledTimes(1);
    expect(groqRestRequests(fetchMock)).toHaveLength(0);
    expect(results[0].status).toBe("banned");
    expect(results[0].confidence).toBe(0.5);
    expect(results[0].edgeCases).toBe("none");
    expect(fakeAnalysisService.upsertAnalysis).toHaveBeenCalledTimes(4);
  });

  it("leaves a degraded batch item uncached and analyzes it alone in the sequential loop", async () => {
    const { service, fakeAnalysisService } = buildService();
    (service as any).aiProvider = new GroqProvider("fake-key");
    const run = new PipelineRun("t");

    const names = ["mystery herb one", "mystery herb two", "mystery herb three", "mystery herb four"];
    createMock
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              content: JSON.stringify({
                // Item 2 has an invalid status: coerced to caution and flagged degraded
                results: names.map((n, i) => ({
                  name: n,
                  status: i === 1 ? "trust_me" : "safe",
                  rationale: `${n} batch rationale`,
                  description: "d",
                  edgeCases: "none",
                  confidence: 0.8,
                })),
              }),
            },
          },
        ],
      })
      .mockResolvedValue({
        choices: [
          { message: { content: JSON.stringify({ status: "caution", rationale: "sequential rationale", description: "d", edgeCases: "e", confidence: 0.7 }) } },
        ],
      });

    const results = await service.analyzeIngredients(names, "food", { run });

    // 1 batch call + ONE sequential call, for the degraded item only
    expect(createMock).toHaveBeenCalledTimes(2);
    expect(results[0].rationale).toBe("mystery herb one batch rationale");
    expect(results[1].rationale).toBe("sequential rationale");
    // Four rows were written; none is the coerced batch answer
    const written = fakeAnalysisService.upsertAnalysis.mock.calls.map((c: any[]) => c[2].rationale);
    expect(written).toHaveLength(4);
    expect(written).toContain("sequential rationale");
    expect(written).not.toContain("mystery herb two batch rationale");
    expect(run.counts.degraded).toBe(1);
  });

  it("a rate limit on the batch call stops the run: the sequential fallback starts no call", async () => {
    const { service, fakeAnalysisService } = buildService();
    (service as any).aiProvider = new GroqProvider("fake-key");
    const run = new PipelineRun("t");
    // A Retry-After far beyond any wait we would accept: fail fast, no retry loop
    createMock.mockRejectedValue(Object.assign(new Error("429 Rate limit reached"), { status: 429, headers: { "retry-after": "3600" } }));

    const names = ["mystery herb one", "mystery herb two", "mystery herb three", "mystery herb four"];
    await expect(service.analyzeIngredients(names, "food", { run })).rejects.toMatchObject({
      provider: true,
      stopRun: true,
      kind: "run_stopped_rate_limit",
    });

    expect(createMock).toHaveBeenCalledTimes(1); // the batch call only
    expect(run.stoppedBy).toBe("rate_limit");
    expect(run.toJSON().providerErrors.rate_limit).toBe(1);
    expect(fakeAnalysisService.upsertAnalysis).not.toHaveBeenCalled();
  });
});

// ── 6. FoodSafetyService is registry-only ────────────────────────────────────

describe("FoodSafetyService is registry-only (the F1 trap)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.COMPOUND_RESEARCH;
  });

  it("never searches the web, whatever keys it is handed", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const keyed = new (FoodSafetyService as any)("fake-google-key", "fake-cx");

    const data = await keyed.lookupFoodIngredient("mystery himalayan herb");

    expect(data.found).toBe(false);
    expect(data.source).toBe("not-found");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("AIVettingService wires it key-less even with Google keys configured and Compound switched off", async () => {
    // Compound's mere existence used to keep it registry-only. Without
    // Compound the keys were handed over, and its own CSE fallback reported
    // found=true, which made the vetting service skip ResearchService.
    process.env.COMPOUND_RESEARCH = "false";
    const { service, fetchMock } = buildKeyedService(true);

    const data = await (service as any).foodSafetyService.lookupFoodIngredient("mystery himalayan herb");

    expect(data.found).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
