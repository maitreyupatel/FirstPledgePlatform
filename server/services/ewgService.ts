/**
 * EWG Skin Deep Service
 * Fetches ingredient safety scores from EWG Skin Deep database
 * Scores: 1-4 = safe, 5-7 = caution, 8-10 = banned
 *
 * OFF unless EWG_LOOKUP=true. EWG answers automated clients with a Cloudflare
 * challenge (403), so the lookup cost two failed round trips per cosmetic
 * ingredient and never produced a score, and it was sent with a browser
 * User-Agent, which is impersonation. When switched on it identifies itself
 * (HONEST_UA), and a fatal answer ends the lookups for the rest of the run.
 * Do not enable it in production without EWG's permission.
 */

import { HONEST_UA } from "../utils/userAgent";
import { LayerGate, OPEN_GATE, classifyHttp } from "./pipelineRun";

export interface EWGIngredientData {
  name: string;
  score: number | null; // 1-10 scale, null if not found
  dataAvailability: string | null; // "Fair", "Good", "Limited", etc.
  url: string;
  concerns: string[];
  found: boolean;
  suggestedMatches?: string[]; // For misspelling detection
}

export class EWGService {
  /** Read at call time, so a test or an operator can flip it without rebuilding the service. */
  static isEnabled(): boolean {
    return process.env.EWG_LOOKUP === "true";
  }

  static searchUrl(name: string): string {
    return `https://www.ewg.org/skindeep/search/?query=${encodeURIComponent(name)}`;
  }

  /** "Not looked up": no score and no request; the source link is the EWG search page. */
  static notLookedUp(name: string): EWGIngredientData {
    return { name, score: null, dataAvailability: null, url: EWGService.searchUrl(name), concerns: [], found: false };
  }

  /**
   * Search for ingredient in EWG Skin Deep database
   * Returns score and data availability information
   */
  async searchIngredient(ingredientName: string, gate: LayerGate = OPEN_GATE): Promise<EWGIngredientData> {
    if (!EWGService.isEnabled()) {
      gate.markOff("ewg");
      return EWGService.notLookedUp(ingredientName);
    }
    if (!gate.allows("ewg")) {
      gate.skip("ewg");
      gate.fallback("ewg");
      return EWGService.notLookedUp(ingredientName);
    }

    try {
      // Try direct ingredient page first
      const directResult = await this.fetchDirectIngredientPage(ingredientName, gate);
      if (directResult.found) {
        return directResult;
      }

      // A fatal answer (challenge, 403) just switched the layer off for the
      // run: the search page would fail the same way, so do not ask
      if (!gate.allows("ewg")) {
        gate.skip("ewg");
        gate.fallback("ewg");
        return EWGService.notLookedUp(ingredientName);
      }

      // If not found, try search page
      const searchResult = await this.searchEWGDatabase(ingredientName, gate);
      if (searchResult.found) {
        return searchResult;
      }

      // If still not found, try with misspelling detection
      const suggestions = await this.findSimilarIngredients(ingredientName);
      return {
        ...EWGService.notLookedUp(ingredientName),
        suggestedMatches: suggestions.length > 0 ? suggestions : undefined,
      };
    } catch (error) {
      console.error(`Error searching EWG for ${ingredientName}:`, error);
      return EWGService.notLookedUp(ingredientName);
    }
  }

  /**
   * One EWG request, reported to the run's gate. `parse` turns a 2xx body
   * into data; the answer is "ok" when that data is usable and "miss" when it
   * is not. A failure is reported as a short code (never the message) and
   * swallowed: EWG is best-effort. Resolves with the data, or null.
   */
  private async fetchAndParse(
    url: string,
    gate: LayerGate,
    parse: (html: string) => EWGIngredientData
  ): Promise<EWGIngredientData | null> {
    let response: Response;
    try {
      response = await fetch(url, {
        headers: { "User-Agent": HONEST_UA },
        // An unanswered EWG request must not hold a cron run past its deadline
        signal: AbortSignal.timeout(10_000),
      });
    } catch (error: any) {
      gate.report("ewg", "transient", { reason: error && error.name === "TimeoutError" ? "timeout" : "network" });
      return null;
    }

    let data: EWGIngredientData | null = null;
    if (response.ok) {
      try {
        data = parse(await response.text());
      } catch {
        gate.report("ewg", "transient", { status: response.status, reason: "bad_body" });
        return null;
      }
    }

    const headers: any = response.headers;
    const cfChallenge = !!headers && typeof headers.get === "function" && headers.get("cf-mitigated") === "challenge";
    const c = classifyHttp("ewg", response.status, { cfChallenge, hasData: !!(data && data.found) });
    gate.report("ewg", c.outcome, { status: response.status, reason: c.reason });
    return data && data.found ? data : null;
  }

  /**
   * Fetch ingredient data from direct EWG ingredient page
   */
  private async fetchDirectIngredientPage(ingredientName: string, gate: LayerGate): Promise<EWGIngredientData> {
    const slug = this.slugify(ingredientName);
    const url = `https://www.ewg.org/skindeep/ingredients/${slug}/`;

    const data = await this.fetchAndParse(url, gate, (html) => this.parseEWGPage(html, ingredientName, url));
    return data || { name: ingredientName, score: null, dataAvailability: null, url, concerns: [], found: false };
  }

  /**
   * Search EWG database using search API/page
   */
  private async searchEWGDatabase(ingredientName: string, gate: LayerGate): Promise<EWGIngredientData> {
    const searchUrl = EWGService.searchUrl(ingredientName);

    const data = await this.fetchAndParse(searchUrl, gate, (html) => this.parseSearchResults(html, ingredientName));
    return data || EWGService.notLookedUp(ingredientName);
  }

  /**
   * Parse EWG ingredient page HTML to extract score and data
   */
  private parseEWGPage(html: string, ingredientName: string, url: string): EWGIngredientData {
    // Extract score from HTML
    // EWG typically displays score in format like "Hazard score: 3" or "Data availability: Fair"
    const scoreMatch = html.match(/hazard[\s-]*score[:\s]*(\d+)/i) ||
                       html.match(/score[:\s]*(\d+)/i) ||
                       html.match(/rating[:\s]*(\d+)/i);
    
    // Clamp BEFORE deriving `found`: the loose regexes above match any
    // "score: N" text in the page, so an out-of-range N used to produce the
    // contradictory found=true/score=null, which downstream treated as an
    // authoritative EWG hit (confidence inflation, skipped verification).
    const rawScore = scoreMatch ? parseInt(scoreMatch[1], 10) : null;
    const score = rawScore !== null && rawScore >= 1 && rawScore <= 10 ? rawScore : null;

    // Extract data availability
    const dataAvailabilityMatch = html.match(/data[\s-]*availability[:\s]*([^<\n]+)/i);
    const dataAvailability = dataAvailabilityMatch ? dataAvailabilityMatch[1].trim() : null;

    // Extract concerns
    const concerns: string[] = [];
    const concernMatches = Array.from(html.matchAll(/concern[:\s]*([^<\n]+)/gi));
    for (const match of concernMatches) {
      concerns.push(match[1].trim());
    }

    return {
      name: ingredientName,
      score,
      dataAvailability,
      url,
      concerns,
      found: score !== null,
    };
  }

  /**
   * Parse search results page to find matching ingredient
   */
  private parseSearchResults(html: string, ingredientName: string): EWGIngredientData {
    // Try to find ingredient links in search results
    // This is a simplified parser - in production you might want to use a proper HTML parser
    const ingredientLinkPattern = /href="(\/skindeep\/ingredients\/[^"]+)"/g;
    const matches = Array.from(html.matchAll(ingredientLinkPattern));
    
    if (matches.length > 0) {
      // Try the first result
      const firstMatch = matches[0][1];
      const fullUrl = firstMatch.startsWith('http') ? firstMatch : `https://www.ewg.org${firstMatch}`;
      
      // Extract score from search result snippet if available.
      // Same clamp-before-found rule as parseEWGPage: never report
      // found=true with a null (out-of-range) score.
      const scoreMatch = html.match(/score[:\s]*(\d+)/i);
      const rawScore = scoreMatch ? parseInt(scoreMatch[1], 10) : null;
      const score = rawScore !== null && rawScore >= 1 && rawScore <= 10 ? rawScore : null;

      return {
        name: ingredientName,
        score,
        dataAvailability: null,
        url: fullUrl,
        concerns: [],
        found: score !== null,
      };
    }

    return {
      name: ingredientName,
      score: null,
      dataAvailability: null,
      url: `https://www.ewg.org/skindeep/search/?query=${encodeURIComponent(ingredientName)}`,
      concerns: [],
      found: false,
    };
  }

  /**
   * Find similar ingredient names (for misspelling detection)
   */
  private async findSimilarIngredients(ingredientName: string): Promise<string[]> {
    // Use Google Custom Search to find similar ingredients
    // This would require Google API key - for now return empty array
    // In production, you could use fuzzy matching or a dedicated API
    
    // Simple fuzzy matching suggestions based on common misspellings
    const suggestions: string[] = [];
    
    // Common patterns: remove spaces, handle capitalization
    const normalized = ingredientName.toLowerCase().trim();
    
    // Try variations
    const variations = [
      normalized.replace(/\s+/g, ''),
      normalized.replace(/\s+/g, '-'),
      normalized.replace(/\s+/g, '_'),
    ];

    // In a real implementation, you'd query EWG or use a similarity algorithm
    // For now, return empty - this can be enhanced with actual search
    
    return suggestions;
  }

  /**
   * Convert ingredient name to URL-friendly slug
   */
  private slugify(name: string): string {
    return name
      .toLowerCase()
      .trim()
      .replace(/[^\w\s-]/g, '')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '');
  }

  /**
   * Determine safety status based on EWG score
   */
  static getStatusFromScore(score: number | null): "safe" | "caution" | "banned" | null {
    if (score === null) return null;
    if (score >= 1 && score <= 4) return "safe";
    if (score >= 5 && score <= 7) return "caution";
    if (score >= 8 && score <= 10) return "banned";
    return null;
  }
}

