/**
 * Groq provider fail-fast (ai_design.md B4, groq_research.md 6.4).
 *
 * Before: any error other than an exhausted 429 or a dropped connection moved
 * on to the next model, so a bad key cost 3 requests per ingredient, a JSON
 * parse failure spent two more models' tokens, and a dead fallback model
 * (qwen/qwen3.6-27b, decommissioned 2026-09-14) was called every time.
 *
 * Now only a GONE model moves to the next model; every other failure is
 * thrown after exactly one request, tagged so the pipeline can classify it
 * (auth, truncated, invalid output, all models gone).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const { createMock, APIConnectionError } = vi.hoisted(() => {
  class APIConnectionError extends Error {}
  return { createMock: vi.fn(), APIConnectionError };
});

vi.mock("groq-sdk", () => ({
  APIConnectionError,
  default: class MockGroq {
    chat = { completions: { create: createMock } };
    constructor(_opts: unknown) {}
  },
}));

import { GroqProvider, resetDeadModels, isModelGone } from "../../server/services/providers/groqProvider.js";
import { classifyProviderError } from "../../server/services/pipelineRun.js";

const EWG = { found: false, score: null, concerns: [] };
const MODEL_A = "openai/gpt-oss-120b";
const MODEL_B = "openai/gpt-oss-20b";

const validVerdict = { status: "safe", rationale: "r", description: "d", edgeCases: "e", confidence: 0.9 };

function ok(content: unknown = validVerdict, extra: Record<string, unknown> = {}) {
  return {
    choices: [{ message: { content: typeof content === "string" ? content : JSON.stringify(content) }, finish_reason: "stop" }],
    ...extra,
  };
}

const gone404 = () => Object.assign(new Error("404 model not found"), { status: 404, error: { error: { code: "model_not_found" } } });
const decommissioned400 = () =>
  Object.assign(new Error("400 model_decommissioned"), { status: 400, error: { code: "model_decommissioned" } });

function provider() {
  return new GroqProvider("fake-key", MODEL_A);
}

beforeEach(() => {
  createMock.mockReset();
  resetDeadModels();
});

describe("auth failures cost one request", () => {
  it("a 401 is thrown after ONE request and classifies as auth", async () => {
    createMock.mockRejectedValue(Object.assign(new Error("401 invalid api key"), { status: 401 }));
    const err = await provider().analyzeIngredient("aqua", EWG, []).catch((e) => e);
    expect(err.status).toBe(401);
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(classifyProviderError(err).kind).toBe("auth");
  });

  it("a 403 behaves the same", async () => {
    createMock.mockRejectedValue(Object.assign(new Error("403 forbidden"), { status: 403 }));
    const err = await provider().analyzeIngredient("aqua", EWG, []).catch((e) => e);
    expect(classifyProviderError(err).stop).toBe("provider_auth");
    expect(createMock).toHaveBeenCalledTimes(1);
  });

  it("a 500 is thrown after one request, not retried on every model", async () => {
    createMock.mockRejectedValue(Object.assign(new Error("500 upstream"), { status: 500 }));
    await expect(provider().analyzeIngredient("aqua", EWG, [])).rejects.toMatchObject({ status: 500 });
    expect(createMock).toHaveBeenCalledTimes(1);
  });

  it("a dropped connection is still thrown at once", async () => {
    createMock.mockRejectedValue(new APIConnectionError("Request timed out."));
    await expect(provider().analyzeIngredient("aqua", EWG, [])).rejects.toBeInstanceOf(APIConnectionError);
    expect(createMock).toHaveBeenCalledTimes(1);
  });
});

describe("gone models", () => {
  it("skips a gone model and never calls it again in this process", async () => {
    createMock.mockRejectedValueOnce(gone404()).mockResolvedValue(ok());

    const p = provider();
    const first = await p.analyzeIngredient("aqua", EWG, []);
    expect(first.status).toBe("safe");
    expect(createMock.mock.calls[0][0].model).toBe(MODEL_A);
    expect(createMock.mock.calls[1][0].model).toBe(MODEL_B);

    await p.analyzeIngredient("glycerin", EWG, []);
    expect(createMock).toHaveBeenCalledTimes(3); // exactly ONE request for the second ingredient
    expect(createMock.mock.calls[2][0].model).toBe(MODEL_B);

    // Dead models are process-wide: a NEW provider instance does not re-probe them
    await provider().analyzeIngredient("water", EWG, []);
    expect(createMock).toHaveBeenCalledTimes(4);
    expect(createMock.mock.calls[3][0].model).toBe(MODEL_B);
  });

  it("recognises the 400 model_decommissioned shape too", async () => {
    createMock.mockRejectedValueOnce(decommissioned400()).mockResolvedValue(ok());
    await provider().analyzeIngredient("aqua", EWG, []);
    expect(createMock.mock.calls[1][0].model).toBe(MODEL_B);
  });

  it("every model gone: allModelsGone, and a further call makes 0 requests", async () => {
    createMock.mockRejectedValue(gone404());
    const p = provider();
    const err = await p.analyzeIngredient("aqua", EWG, []).catch((e) => e);
    expect(err.allModelsGone).toBe(true);
    expect(classifyProviderError(err)).toEqual({ kind: "model_gone", outcome: "fatal", stop: "provider_gone" });
    const calls = createMock.mock.calls.length;
    expect(calls).toBe(2); // the two live models, once each

    const again = await p.analyzeIngredient("glycerin", EWG, []).catch((e) => e);
    expect(again.allModelsGone).toBe(true);
    expect(createMock).toHaveBeenCalledTimes(calls);
  });

  it("isModelGone reads the error code, the 404 status and the message", () => {
    expect(isModelGone({ status: 404 })).toBe(true);
    expect(isModelGone({ status: 400, error: { code: "model_decommissioned" } })).toBe(true);
    expect(isModelGone({ error: { error: { code: "model_not_found" } } })).toBe(true);
    expect(isModelGone({ message: "The model `x` has been decommissioned" })).toBe(true);
    expect(isModelGone({ message: "The model `x` does not exist" })).toBe(true);
    expect(isModelGone({ status: 401 })).toBe(false);
    expect(isModelGone({ status: 500, message: "boom" })).toBe(false);
    expect(isModelGone(undefined)).toBe(false);
  });

  it("isModelGone ignores the model's own output inside an error body", () => {
    // The SDK puts the whole body into error.message; a json_validate_failed 400 carries failed_generation
    const body = { error: { message: "Failed to generate JSON.", type: "invalid_request_error", code: "json_validate_failed", failed_generation: "earlier concerns are no longer supported; this does not exist" } };
    expect(isModelGone({ status: 400, error: body, message: "400 " + JSON.stringify(body) })).toBe(false);
    const gone = { error: { message: "The model `x` has been decommissioned", code: "model_x" } };
    expect(isModelGone({ status: 400, error: gone, message: "400 " + JSON.stringify(gone) })).toBe(true);
  });
});

describe("request shape", () => {
  it("bounds the completion and never requests the dead qwen fallback", async () => {
    createMock.mockRejectedValueOnce(gone404()).mockRejectedValueOnce(gone404());
    await provider().analyzeIngredient("aqua", EWG, []).catch(() => undefined);
    for (const call of createMock.mock.calls) {
      expect(call[0].max_completion_tokens).toBe(2048);
      expect(String(call[0].model)).not.toMatch(/qwen/i);
    }
    expect(createMock).toHaveBeenCalledTimes(2);
  });
});

describe("unusable output is a failure, not a verdict", () => {
  it("finish_reason=length rejects as truncated after ONE call (no model hop) and keeps the usage", async () => {
    createMock.mockResolvedValue({
      choices: [{ message: { content: "{\"status\":\"sa" }, finish_reason: "length" }],
      usage: { prompt_tokens: 700, completion_tokens: 2048 },
    });
    const err = await provider().analyzeIngredient("aqua", EWG, []).catch((e) => e);
    expect(err.truncated).toBe(true);
    expect(err.usage).toMatchObject({ model: MODEL_A, prompt: 700, completion: 2048 });
    expect(classifyProviderError(err).kind).toBe("truncated");
    expect(createMock).toHaveBeenCalledTimes(1);
  });

  it("non-JSON content rejects as invalidOutput after ONE call", async () => {
    createMock.mockResolvedValue(ok("not json"));
    const err = await provider().analyzeIngredient("aqua", EWG, []).catch((e) => e);
    expect(err.invalidOutput).toBe(true);
    expect(classifyProviderError(err).kind).toBe("invalid_output");
    expect(createMock).toHaveBeenCalledTimes(1);
  });

  it("empty content rejects as invalidOutput after ONE call", async () => {
    createMock.mockResolvedValue({ choices: [{ message: { content: "" }, finish_reason: "stop" }] });
    const err = await provider().analyzeIngredient("aqua", EWG, []).catch((e) => e);
    expect(err.invalidOutput).toBe(true);
    expect(createMock).toHaveBeenCalledTimes(1);
  });
});

describe("results carry usage and the degraded flag", () => {
  it("returns usage with the model that answered", async () => {
    createMock.mockResolvedValue(
      ok(validVerdict, { usage: { prompt_tokens: 700, completion_tokens: 900, completion_tokens_details: { reasoning_tokens: 400 } } }),
    );
    const result = await provider().analyzeIngredient("aqua", EWG, []);
    expect(result.usage).toEqual({ model: MODEL_A, prompt: 700, completion: 900, reasoning: 400 });
    expect(result.degraded).toBeUndefined();
  });

  it("still names the model when the API sends no usage block", async () => {
    createMock.mockResolvedValue(ok());
    const result = await provider().analyzeIngredient("aqua", EWG, []);
    expect(result.usage).toEqual({ model: MODEL_A, prompt: 0, completion: 0, reasoning: 0 });
  });

  it("marks an invalid status as degraded (coerced to caution, confidence capped)", async () => {
    createMock.mockResolvedValue(ok({ status: "trust_me", rationale: "r", description: "d", edgeCases: "e", confidence: 0.99 }));
    const result = await provider().analyzeIngredient("aqua", EWG, []);
    expect(result.status).toBe("caution");
    expect(result.confidence).toBeLessThanOrEqual(0.3);
    expect(result.degraded).toBe(true);
  });
});

describe("batch call", () => {
  const items = [{ name: "aqua" }, { name: "glycerin" }];
  const batchOk = (names: string[], extra: Record<string, unknown> = {}) =>
    ok({ results: names.map((n) => ({ name: n, ...validVerdict })) }, extra);

  it("returns the verdicts with the batch usage attached once", async () => {
    createMock.mockResolvedValue(batchOk(["aqua", "glycerin"], { usage: { prompt_tokens: 1000, completion_tokens: 1500 } }));
    const out = await provider().analyzeIngredientsBatch(items, "cosmetic");
    expect(out).toHaveLength(2);
    expect(out.usage).toEqual({ model: MODEL_A, prompt: 1000, completion: 1500, reasoning: 0 });
  });

  it("finish_reason=length rejects as truncated", async () => {
    createMock.mockResolvedValue({ choices: [{ message: { content: "{\"results\":[" }, finish_reason: "length" }] });
    const err = await provider().analyzeIngredientsBatch(items, "cosmetic").catch((e) => e);
    expect(err.truncated).toBe(true);
  });

  it("non-JSON content rejects as invalidOutput", async () => {
    createMock.mockResolvedValue(ok("nope"));
    const err = await provider().analyzeIngredientsBatch(items, "cosmetic").catch((e) => e);
    expect(err.invalidOutput).toBe(true);
  });

  it("a shape mismatch rejects as invalidOutput", async () => {
    createMock.mockResolvedValue(batchOk(["aqua"]));
    const err = await provider().analyzeIngredientsBatch(items, "cosmetic").catch((e) => e);
    expect(err.invalidOutput).toBe(true);
    expect(String(err.message)).toMatch(/shape mismatch/i);
  });

  it("an item with an invalid status is flagged degraded", async () => {
    createMock.mockResolvedValue(ok({ results: [{ name: "aqua", ...validVerdict }, { name: "glycerin", status: "??", rationale: "r" }] }));
    const out = await provider().analyzeIngredientsBatch(items, "cosmetic");
    expect(out[0].degraded).toBeUndefined();
    expect(out[1].degraded).toBe(true);
  });
});
