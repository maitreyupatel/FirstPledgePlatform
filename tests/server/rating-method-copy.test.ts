/**
 * "How ratings are made" must stay true of the pipeline (Dec 2026).
 *
 * The old Home copy promised "No rating is published without human sign-off"
 * while the cron published on automatic checks (28 of the 60 published
 * products). The new copy lives in client/src/lib/ratingMethod.ts; this test
 * ties its numbers to the real publish gate.
 */
import { describe, it, expect } from "vitest";
import { evaluatePublishGate } from "../../server/services/publishGate";
import { PUBLISH_RULES, RATING_METHOD_STEPS, RATING_METHOD_NOTES } from "../../client/src/lib/ratingMethod";

const text = RATING_METHOD_STEPS.map((s) => s.title + " " + s.body).concat(RATING_METHOD_NOTES).join(" ");
const ing = (name: string, confidence: number, status: "safe" | "caution" | "banned" = "safe") => ({ name, status, confidence });

describe("the published thresholds are the gate's thresholds", () => {
  it("per-ingredient confidence", () => {
    const min = PUBLISH_RULES.minIngredientConfidence;
    // Pad with confident ingredients so only the per-ingredient rule can fail.
    const pad = [ing("Sugar", 0.95), ing("Salt", 0.95), ing("Water", 0.95)];
    expect(evaluatePublishGate([ing("Citric Acid", min), ...pad]).publish).toBe(true);
    expect(evaluatePublishGate([ing("Citric Acid", min - 0.01), ...pad]).publish).toBe(false);
  });

  it("average confidence", () => {
    const avg = PUBLISH_RULES.minAverageConfidence;
    expect(evaluatePublishGate([ing("Sugar", avg), ing("Salt", avg)]).publish).toBe(true);
    expect(evaluatePublishGate([ing("Sugar", avg - 0.01), ing("Salt", avg - 0.01)]).publish).toBe(false);
  });

  it("an avoid (banned) verdict and an incomplete label both hold the product", () => {
    expect(evaluatePublishGate([ing("Sugar", 0.9), ing("Lilial", 0.9, "banned")]).publish).toBe(false);
    expect(evaluatePublishGate([ing("Sugar", 0.9)], { totalParsed: 2 }).publish).toBe(false);
  });

  it("the copy states those numbers", () => {
    expect(text).toContain(Math.round(PUBLISH_RULES.minIngredientConfidence * 100) + "%");
    expect(text).toContain(Math.round(PUBLISH_RULES.minAverageConfidence * 100) + "%");
  });
});

describe("the copy is honest", () => {
  it("says publishing is automatic and nobody reviews the ratings first", () => {
    expect(text).toMatch(/No expert reviews the ratings before they appear/);
    expect(text).toMatch(/AI language model/);
    expect(text).toMatch(/Open Food Facts and Open Beauty Facts/);
    expect(text).toMatch(/marked as searches/);
    expect(text).toMatch(/not medical or dietary advice/);
  });

  it("makes none of the false claims", () => {
    for (const phrase of ["sign-off", "peer-reviewed", "expert reviewers", "every source", "verified by"]) {
      expect(text.toLowerCase()).not.toContain(phrase);
    }
  });
});
