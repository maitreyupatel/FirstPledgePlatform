/**
 * AI Provider Interface
 * Supports multiple AI providers: Gemini, OpenAI, Anthropic, Groq
 */

import type { ProductType } from "@shared/types";

/** Tokens one provider call spent, and the model that answered. */
export interface ProviderUsage {
  model: string;
  prompt: number;
  completion: number;
  reasoning: number;
}

/**
 * What a provider resolves with. `usage` travels on the value (not on a
 * provider field: the provider is shared by concurrent runs) and `degraded`
 * marks an answer that had to be coerced to fail-safe defaults (see
 * validateAnalysisResult): usable for the product at hand, never cached.
 */
export interface ProviderVerdict {
  status: "safe" | "caution" | "banned";
  rationale: string;
  description: string;
  edgeCases: string;
  confidence: number;
  usage?: ProviderUsage;
  degraded?: boolean;
}

export interface AIProvider {
  analyzeIngredient(
    ingredientName: string,
    ewgData: any,
    researchSources: any[],
    productType?: ProductType
  ): Promise<ProviderVerdict>;
}

export type AIProviderType = "gemini" | "openai" | "anthropic" | "groq" | "huggingface";

