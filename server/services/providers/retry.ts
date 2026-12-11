/**
 * Bounded retry for provider rate limits (HTTP 429).
 *
 * Replaces the previous unbounded recursion: a sustained rate limit now fails
 * after a fixed number of attempts with a structured error instead of
 * recursing until the serverless function dies.
 *
 * A limit that waiting cannot clear (x-should-retry: false, a spent DAILY
 * budget, a Retry-After longer than the longest wait) fails at once.
 */

export interface RateLimitRetryOptions {
  /** Retries after the initial attempt (default 3). */
  maxRetries?: number;
  /** First backoff delay in ms (default 1000; doubles each retry). */
  baseDelayMs?: number;
  /** Upper bound for any single delay (default 30000). */
  maxDelayMs?: number;
  /** Injectable sleep for tests. */
  sleep?: (ms: number) => Promise<void>;
}

export function isRateLimitError(error: any): boolean {
  return error?.status === 429 || error?.response?.status === 429;
}

/** A response header, from a plain header object or a fetch-style Headers. */
function headerOf(error: any, name: string): string | null {
  const h = error && error.headers;
  if (!h) return null;
  if (typeof h.get === "function") return h.get(name);
  const v = h[name];
  return v === undefined || v === null ? null : String(v);
}

// Groq names the spent window in the 429 body: "... on tokens per day (TPD): Limit 200000 ..."
const DAILY = new RegExp("per day \\((TPD|RPD)\\)", "i");

/** The DAILY token/request budget is spent: nothing clears it before tomorrow. */
export function isDailyLimit(error: any): boolean {
  const body = (error && error.error) || {};
  const msg = String(body.message || (body.error && body.error.message) || (error && error.message) || "");
  return DAILY.test(msg);
}

export class RateLimitExhaustedError extends Error {
  readonly code = "RATE_LIMITED";
  readonly status = 429;
  /** A daily (TPD/RPD) budget is spent. */
  readonly daily: boolean;
  /** How long the provider asked us to wait, when it said. */
  readonly retryAfterMs: number | null;

  constructor(
    providerName: string,
    attempts: number,
    readonly cause?: unknown,
    info: { daily?: boolean; retryAfterMs?: number | null } = {}
  ) {
    super(`${providerName} rate limit persisted after ${attempts} retries — giving up`);
    this.name = "RateLimitExhaustedError";
    this.daily = info.daily === true;
    this.retryAfterMs = info.retryAfterMs ?? null;
  }
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function withRateLimitRetry<T>(
  fn: () => Promise<T>,
  providerName: string,
  options: RateLimitRetryOptions = {}
): Promise<T> {
  const maxRetries = options.maxRetries ?? 3;
  const baseDelayMs = options.baseDelayMs ?? 1000;
  const maxDelayMs = options.maxDelayMs ?? 30_000;
  const sleep = options.sleep ?? defaultSleep;

  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error: any) {
      if (!isRateLimitError(error)) throw error;
      lastError = error;

      // Retry-After is in seconds
      const retryAfterSeconds = Number(headerOf(error, "retry-after"));
      const retryAfterMs =
        Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0 ? retryAfterSeconds * 1000 : null;

      // A limit that waiting cannot clear fails at once: the provider said
      // not to retry, the daily budget is spent, or it asked for a wait
      // longer than we would ever sleep. Sleeping and retrying those only
      // burns the run's time budget (the 429 body names the spent window).
      const daily = isDailyLimit(error);
      if (headerOf(error, "x-should-retry") === "false" || daily || (retryAfterMs !== null && retryAfterMs > maxDelayMs)) {
        throw new RateLimitExhaustedError(providerName, attempt, error, { daily, retryAfterMs });
      }
      if (attempt === maxRetries) break;

      // Honour a short Retry-After when the provider sends it
      const delayMs = retryAfterMs !== null ? retryAfterMs : Math.min(baseDelayMs * 2 ** attempt, maxDelayMs);

      console.warn(`⚠️  ${providerName} rate limited (429). Retry ${attempt + 1}/${maxRetries} in ${delayMs}ms`);
      await sleep(delayMs);
    }
  }

  throw new RateLimitExhaustedError(providerName, maxRetries, lastError);
}
