/**
 * "How ratings are made": the one place this copy lives. Rendered on Home
 * (#how-it-works) and in a collapsible block on every product page.
 *
 * Every sentence must stay true of the code. tests/server/rating-method-copy.test.ts
 * checks the numbers against evaluatePublishGate (server/services/publishGate.ts);
 * tests/client/trust-copy.test.ts lists the claims that were false in Dec 2026
 * and must not come back.
 *
 * No JSX here, so node-env tests can import it.
 */

/** Mirrors server/services/publishGate.ts (per-ingredient < 0.6 holds; average < 0.7 holds). */
export const PUBLISH_RULES = {
  minIngredientConfidence: 0.6,
  minAverageConfidence: 0.7,
} as const;

export interface RatingMethodStep {
  step: string;
  title: string;
  body: string;
}

function pct(x: number): string {
  return Math.round(x * 100) + "%";
}

export const RATING_METHOD_STEPS: RatingMethodStep[] = [
  {
    step: "01",
    title: "Product data",
    body:
      "Product names, brands, ingredient lists and photos come from Open Food Facts and Open Beauty Facts, " +
      "open databases filled in by volunteers. If a label was misread there, it can be wrong here too.",
  },
  {
    step: "02",
    title: "AI rating",
    body:
      "An AI language model rates each ingredient safe, caution or avoid and writes the note you see. " +
      "It may be shown short web search results, but it does not read full studies. " +
      "There are two exceptions. Common food additives with an E or INS number take their rating from a fixed list " +
      "that links to EFSA, U.S. FDA or WHO documents; the note is usually still written by the AI. " +
      "Generic label terms such as \"spices and condiments\" get a fixed caution rating and note, with a link to " +
      "FSSAI's labelling rules, because the label does not say what they contain.",
  },
  {
    step: "03",
    title: "Automatic publishing checks",
    body:
      "The daily import publishes a product only if no ingredient is rated avoid, every ingredient has a confidence score of at least " +
      pct(PUBLISH_RULES.minIngredientConfidence) +
      " (" +
      pct(PUBLISH_RULES.minAverageConfidence) +
      " on average) and the whole ingredient list was analysed. The confidence score is the AI's own estimate. " +
      "Other products stay unpublished. No expert reviews the ratings before they appear; an administrator can " +
      "correct or publish a product by hand.",
  },
  {
    step: "04",
    title: "Links you can check",
    body:
      "Each ingredient has one link. Some open a regulator's document. Others open a search on USDA FoodData Central " +
      "or EWG Skin Deep; those are marked as searches and are not sources for the rating.",
  },
];

export const RATING_METHOD_NOTES: string[] = [
  "Ratings are made when a product is added and are not updated automatically.",
  "This is general information, not medical or dietary advice.",
];
