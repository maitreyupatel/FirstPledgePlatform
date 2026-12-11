/**
 * Degraded model output (ai_design.md B4/D0). A response whose status is
 * outside the whitelist or whose rationale is missing is still coerced to a
 * fail-safe verdict (caution, capped confidence), but it is flagged so the
 * pipeline never CACHES it as if the model had answered: the next run asks
 * again. A valid answer carries no flag at all.
 *
 * Kept apart from prompt-safety.test.ts, whose source holds a literal NUL
 * byte that editing tools can corrupt.
 */
import { describe, it, expect } from "vitest";
import { validateAnalysisResult } from "../../server/services/providers/promptSafety.js";

const valid = { status: "safe", rationale: "A real rationale.", description: "d", edgeCases: "e", confidence: 0.9 };

describe("validateAnalysisResult marks degraded output", () => {
  it("an invalid status is degraded", () => {
    const r = validateAnalysisResult({ ...valid, status: "totally_safe_trust_me" }, "x", "default");
    expect(r.status).toBe("caution");
    expect(r.degraded).toBe(true);
  });

  it("a missing status is degraded", () => {
    expect(validateAnalysisResult({ ...valid, status: undefined }, "x", "default").degraded).toBe(true);
  });

  it("a missing rationale is degraded", () => {
    const r = validateAnalysisResult({ ...valid, rationale: undefined }, "x", "default");
    expect(r.rationale).toBe("x requires review.");
    expect(r.degraded).toBe(true);
  });

  it("a missing or blank rationale cannot keep a high confidence (it must fall under the publish gates)", () => {
    expect(validateAnalysisResult({ ...valid, rationale: undefined, confidence: 0.95 }, "x", "default").confidence).toBeLessThanOrEqual(0.3);
    expect(validateAnalysisResult({ ...valid, rationale: "  ", confidence: 0.95 }, "x", "default").confidence).toBeLessThanOrEqual(0.3);
    expect(validateAnalysisResult({ ...valid, confidence: 0.95 }, "x", "default").confidence).toBe(0.95); // a real rationale is untouched
  });

  it("a blank rationale is degraded", () => {
    expect(validateAnalysisResult({ ...valid, rationale: "   " }, "x", "default").degraded).toBe(true);
  });

  it("a non-string rationale is degraded", () => {
    expect(validateAnalysisResult({ ...valid, rationale: 12 }, "x", "default").degraded).toBe(true);
  });

  it("a non-object answer is degraded", () => {
    expect(validateAnalysisResult(null, "x", "default").degraded).toBe(true);
    expect(validateAnalysisResult("caution", "x", "default").degraded).toBe(true);
  });

  it("a valid answer has no degraded key at all", () => {
    const r = validateAnalysisResult(valid, "x", "default");
    expect(r).not.toHaveProperty("degraded");
    expect(r).toEqual({ status: "safe", rationale: "A real rationale.", description: "d", edgeCases: "e", confidence: 0.9 });
  });

  it("missing optional fields alone (description, edgeCases, confidence) do not degrade", () => {
    const r = validateAnalysisResult({ status: "caution", rationale: "Because." }, "x", "default");
    expect(r).not.toHaveProperty("degraded");
    expect(r.description).toBe("default");
  });
});
