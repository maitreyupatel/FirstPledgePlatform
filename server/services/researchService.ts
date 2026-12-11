/**
 * Research Service
 * Searches multiple sources (Healthline, PubMed, FDA) for ingredient information
 */

import { LayerGate, OPEN_GATE, classifyHttp } from "./pipelineRun";

export interface ResearchResult {
  source: "healthline" | "pubmed" | "fda" | "fssai" | "other";
  url: string;
  title: string;
  snippet: string;
  relevance: number; // 0-1 relevance score
}

export type ResearchContext = "cosmetic" | "food";

export class ResearchService {
  /** An unanswered search must not hold a cron run past its deadline. */
  static readonly TIMEOUT_MS = 8_000;

  private googleApiKey?: string;
  private googleCxId?: string;
  private lastRequestTime: number = 0;
  private minDelayBetweenRequests: number = 100; // 100ms delay between requests
  private consecutiveErrors: number = 0;
  private maxConsecutiveErrors: number = 3;

  // Google Custom Search free tier: 100 queries/day. Track usage so a cron
  // run cannot silently exhaust the quota; degrade to EWG + AI when spent.
  private readonly dailyQuotaLimit: number;
  private quotaDate: string = "";
  private quotaUsed: number = 0;
  private warnedApproachingQuota: boolean = false;

  constructor(googleApiKey?: string, googleCxId?: string) {
    this.googleApiKey = googleApiKey;
    this.googleCxId = googleCxId;
    const configured = parseInt(process.env.GOOGLE_SEARCH_DAILY_LIMIT ?? "100", 10);
    this.dailyQuotaLimit = Number.isFinite(configured) && configured > 0 ? configured : 100;
  }

  /** Remaining Google Search quota for today (UTC). Exposed for observability and tests. */
  getQuotaState(): { used: number; limit: number; exhausted: boolean } {
    this.rollQuotaWindow();
    return { used: this.quotaUsed, limit: this.dailyQuotaLimit, exhausted: this.quotaUsed >= this.dailyQuotaLimit };
  }

  private rollQuotaWindow(): void {
    const today = new Date().toISOString().slice(0, 10);
    if (today !== this.quotaDate) {
      this.quotaDate = today;
      this.quotaUsed = 0;
      this.warnedApproachingQuota = false;
    }
  }

  private hasQuota(): boolean {
    this.rollQuotaWindow();
    return this.quotaUsed < this.dailyQuotaLimit;
  }

  private spendQuota(): void {
    this.quotaUsed++;
    if (!this.warnedApproachingQuota && this.quotaUsed >= this.dailyQuotaLimit * 0.8) {
      this.warnedApproachingQuota = true;
      console.warn(
        `⚠️  Google Search quota at ${this.quotaUsed}/${this.dailyQuotaLimit} today — approaching the daily limit.`,
      );
    }
    if (this.quotaUsed === this.dailyQuotaLimit) {
      console.warn(
        `⚠️  Google Search daily quota (${this.dailyQuotaLimit}) exhausted — research enrichment disabled until tomorrow. EWG + AI analysis continue unaffected.`,
      );
    }
  }

  /**
   * Search multiple research sources for ingredient information.
   * Context selects the source plan:
   *  - "cosmetic": Healthline, PubMed, FDA (topical safety framing)
   *  - "food": FSSAI (Indian regulator — primary for this platform),
   *    PubMed food safety, FDA food additive/GRAS
   */
  async searchIngredient(
    ingredientName: string,
    context: ResearchContext = "cosmetic",
    gate: LayerGate = OPEN_GATE,
  ): Promise<ResearchResult[]> {
    const results: ResearchResult[] = [];

    if (!this.googleApiKey || !this.googleCxId) {
      // Optional layer: not configured means no request and no failure
      gate.markOff("cse");
      return results;
    }

    // A dead key or a spent quota on this warm instance: do not ask again
    if (this.consecutiveErrors >= this.maxConsecutiveErrors) {
      console.debug("Skipping research search due to consecutive API errors");
      gate.skip("cse");
      gate.fallback("cse");
      return results;
    }

    const plan: Array<{ label: string; run: () => Promise<ResearchResult | null> }> =
      context === "food"
        ? [
            { label: "FSSAI", run: () => this.searchFSSAI(ingredientName, gate) },
            { label: "PubMed", run: () => this.searchPubMedFood(ingredientName, gate) },
            { label: "FDA", run: () => this.searchFDAFood(ingredientName, gate) },
          ]
        : [
            { label: "Healthline", run: () => this.searchHealthline(ingredientName, gate) },
            { label: "PubMed", run: () => this.searchPubMed(ingredientName, gate) },
            { label: "FDA", run: () => this.searchFDA(ingredientName, gate) },
          ];

    for (const step of plan) {
      // Quota-exhausted: skip remaining research (EWG/E-number + AI continue)
      if (!this.hasQuota()) break;
      // Switched off for this run by an earlier answer (a dead key, or three
      // transient failures in a row): sticky, so the rest of the plan and
      // every later ingredient of the run is skipped
      if (!gate.allows("cse")) {
        gate.skip("cse");
        gate.fallback("cse");
        break;
      }
      try {
        await this.rateLimit();
        const result = await step.run();
        if (result) {
          results.push(result);
          this.consecutiveErrors = 0; // Reset on success
        }
      } catch (error: any) {
        this.handleSearchError(error, step.label, ingredientName);
      }
    }

    // Sort by relevance
    return results.sort((a, b) => b.relevance - a.relevance);
  }

  /**
   * Rate limiting to avoid hitting API limits
   */
  private async rateLimit(): Promise<void> {
    const now = Date.now();
    const timeSinceLastRequest = now - this.lastRequestTime;
    
    if (timeSinceLastRequest < this.minDelayBetweenRequests) {
      await this.sleep(this.minDelayBetweenRequests - timeSinceLastRequest);
    }
    
    this.lastRequestTime = Date.now();
  }

  /**
   * Handle search errors gracefully
   */
  private handleSearchError(error: any, source: string, ingredientName: string): void {
    // Don't log every error - only log significant ones
    const isServerError = error.status >= 500;
    const isQuotaError = error.status === 429 || error.message?.includes("quota");
    
    if (isQuotaError) {
      this.consecutiveErrors++;
      if (this.consecutiveErrors === 1) {
        console.warn(`⚠️  Google Search API quota/rate limit hit. Research search temporarily disabled.`);
      }
    } else if (isServerError && this.consecutiveErrors === 0) {
      // Only log first server error
      console.warn(`⚠️  Google Search API error (${error.status}). Research search may be unavailable.`);
      this.consecutiveErrors++;
    }
    
    // Client errors (400/401/403/404) were already reported as fatal in
    // searchGoogle (which also stops this instance); nothing more to count
  }

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /**
   * Search Healthline for ingredient information
   */
  private async searchHealthline(ingredientName: string, gate: LayerGate): Promise<ResearchResult | null> {
    const query = `site:healthline.com ${ingredientName} skincare cosmetic ingredient`;
    return this.searchGoogle(query, "healthline", ingredientName, gate);
  }

  /**
   * Search PubMed for scientific research
   */
  private async searchPubMed(ingredientName: string, gate: LayerGate): Promise<ResearchResult | null> {
    const query = `site:pubmed.ncbi.nlm.nih.gov ${ingredientName} safety cosmetic`;
    return this.searchGoogle(query, "pubmed", ingredientName, gate);
  }

  /**
   * Search FDA for regulatory information
   */
  private async searchFDA(ingredientName: string, gate: LayerGate): Promise<ResearchResult | null> {
    const query = `site:fda.gov ${ingredientName} cosmetic ingredient safety`;
    return this.searchGoogle(query, "fda", ingredientName, gate);
  }

  /**
   * Search FSSAI (Food Safety and Standards Authority of India) — the primary
   * regulatory context for food products on this India-focused platform.
   */
  private async searchFSSAI(ingredientName: string, gate: LayerGate): Promise<ResearchResult | null> {
    const query = `site:fssai.gov.in ${ingredientName} food additive standard`;
    return this.searchGoogle(query, "fssai", ingredientName, gate);
  }

  /** Food-framed PubMed search (dietary safety, not topical). */
  private async searchPubMedFood(ingredientName: string, gate: LayerGate): Promise<ResearchResult | null> {
    const query = `site:pubmed.ncbi.nlm.nih.gov ${ingredientName} food safety dietary`;
    return this.searchGoogle(query, "pubmed", ingredientName, gate);
  }

  /** Food-framed FDA search (additive status / GRAS, not cosmetic). */
  private async searchFDAFood(ingredientName: string, gate: LayerGate): Promise<ResearchResult | null> {
    const query = `site:fda.gov ${ingredientName} food additive GRAS`;
    return this.searchGoogle(query, "fda", ingredientName, gate);
  }

  /**
   * Generic Google Custom Search. Every answer is reported to the run's gate
   * (sticky failure), and neither the request URL (it carries the API key)
   * nor the response body ever ends up in an error or a log line.
   */
  private async searchGoogle(
    query: string,
    source: ResearchResult["source"],
    ingredientName: string,
    gate: LayerGate
  ): Promise<ResearchResult | null> {
    if (!this.googleApiKey || !this.googleCxId) {
      return null;
    }

    const url = `https://www.googleapis.com/customsearch/v1?key=${this.googleApiKey}&cx=${this.googleCxId}&q=${encodeURIComponent(query)}&num=1`;

    // Every request counts against the daily quota, success or failure
    this.spendQuota();
    let response: Response;
    try {
      response = await fetch(url, { signal: AbortSignal.timeout(ResearchService.TIMEOUT_MS) });
    } catch (e: any) {
      gate.report("cse", "transient", { reason: e && e.name === "TimeoutError" ? "timeout" : "network" });
      // Never the original error: its text can carry the URL
      throw Object.assign(new Error("Google Search request failed"), { status: 0 });
    }

    if (!response.ok) {
      const c = classifyHttp("cse", response.status);
      gate.report("cse", c.outcome, { status: response.status, reason: c.reason });
      // A dead key or a spent quota fails the same way for every caller, so
      // this warm instance stops asking too, even for callers without a run
      // (a key change needs a redeploy on Vercel anyway)
      if (c.outcome === "fatal" || c.outcome === "rate_limited") this.consecutiveErrors = this.maxConsecutiveErrors;
      // Thrown for handleSearchError; the response body is dropped
      throw Object.assign(new Error(`Google Search API error: ${response.status}`), { status: response.status });
    }

    let data: any;
    try {
      data = await response.json();
    } catch {
      gate.report("cse", "transient", { status: response.status, reason: "bad_body" });
      throw Object.assign(new Error("Google Search returned an unreadable body"), { status: 0 });
    }

    const hasItems = !!(data && data.items && data.items.length > 0);
    gate.report("cse", hasItems ? "ok" : "miss", { status: response.status });
    if (!hasItems) return null;

    const item = data.items[0];

    // Calculate relevance based on title and snippet matching ingredient name
    const relevance = this.calculateRelevance(
      item.title + " " + item.snippet,
      ingredientName
    );

    return {
      source,
      url: item.link,
      title: item.title,
      snippet: item.snippet,
      relevance,
    };
  }

  /**
   * Calculate relevance score based on how well the text matches the ingredient name
   */
  private calculateRelevance(text: string, ingredientName: string): number {
    const lowerText = text.toLowerCase();
    const lowerIngredient = ingredientName.toLowerCase();
    
    // Exact match
    if (lowerText.includes(lowerIngredient)) {
      return 0.9;
    }

    // Partial match (words)
    const ingredientWords = lowerIngredient.split(/\s+/);
    const matchedWords = ingredientWords.filter(word => 
      word.length > 3 && lowerText.includes(word)
    ).length;
    
    const matchRatio = matchedWords / ingredientWords.length;
    return Math.min(0.8, matchRatio * 0.8);
  }
}

