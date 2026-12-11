/**
 * Rate-limit retry tests.
 * Invariants:
 *  1. A sustained 429 fails after a bounded number of retries with a
 *     structured error — no unbounded recursion
 *  2. Backoff is exponential (1s, 2s, 4s by default) and honours Retry-After
 *  3. Non-429 errors are not retried
 *  4. A limit that waiting cannot clear (x-should-retry: false, a spent DAILY
 *     budget, a Retry-After longer than the longest wait) fails at once instead
 *     of sleeping the run's time budget away
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  withRateLimitRetry,
  RateLimitExhaustedError,
  isRateLimitError,
  isDailyLimit,
} from "../../server/services/providers/retry.js";

const rateLimitError = () => Object.assign(new Error("429 Too Many Requests"), { status: 429 });

function recordingSleep(delays: number[]) {
  return (ms: number) => {
    delays.push(ms);
    return Promise.resolve();
  };
}

describe("withRateLimitRetry", () => {
  it("gives up after 3 retries with a structured error", async () => {
    const fn = vi.fn().mockRejectedValue(rateLimitError());
    const delays: number[] = [];

    await expect(
      withRateLimitRetry(fn, "TestProvider", { sleep: recordingSleep(delays) })
    ).rejects.toBeInstanceOf(RateLimitExhaustedError);

    expect(fn).toHaveBeenCalledTimes(4); // initial + 3 retries
    expect(delays).toEqual([1000, 2000, 4000]); // exponential backoff
  });

  it("exposes code and status on the exhaustion error for structured handling", async () => {
    const fn = vi.fn().mockRejectedValue(rateLimitError());
    const err = await withRateLimitRetry(fn, "TestProvider", { sleep: async () => {} }).catch((e) => e);
    expect(err.code).toBe("RATE_LIMITED");
    expect(err.status).toBe(429);
    expect(err.message).toContain("TestProvider");
  });

  it("succeeds when a retry eventually goes through", async () => {
    const fn = vi
      .fn()
      .mockRejectedValueOnce(rateLimitError())
      .mockRejectedValueOnce(rateLimitError())
      .mockResolvedValue("ok");

    const result = await withRateLimitRetry(fn, "TestProvider", { sleep: async () => {} });
    expect(result).toBe("ok");
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it("does not retry non-429 errors", async () => {
    const fn = vi.fn().mockRejectedValue(Object.assign(new Error("boom"), { status: 500 }));
    await expect(withRateLimitRetry(fn, "TestProvider", { sleep: async () => {} })).rejects.toThrow("boom");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("honours the Retry-After header when present", async () => {
    const err = Object.assign(new Error("429"), { status: 429, headers: { "retry-after": "7" } });
    const fn = vi.fn().mockRejectedValueOnce(err).mockResolvedValue("ok");
    const delays: number[] = [];

    await withRateLimitRetry(fn, "TestProvider", { sleep: recordingSleep(delays) });
    expect(delays).toEqual([7000]);
  });
});

describe("isRateLimitError", () => {
  it("detects direct and nested 429 status", () => {
    expect(isRateLimitError({ status: 429 })).toBe(true);
    expect(isRateLimitError({ response: { status: 429 } })).toBe(true);
    expect(isRateLimitError({ status: 500 })).toBe(false);
    expect(isRateLimitError(undefined)).toBe(false);
  });
});

// ── GroqProvider integration: bounded retry, no model hopping on rate limit ──

const { createMock } = vi.hoisted(() => ({ createMock: vi.fn() }));

vi.mock("groq-sdk", () => ({
  APIConnectionError: class APIConnectionError extends Error {},
  default: class MockGroq {
    chat = { completions: { create: createMock } };
    constructor(_opts: unknown) {}
  },
}));

import { GroqProvider } from "../../server/services/providers/groqProvider.js";

describe("GroqProvider under sustained 429", () => {
  beforeEach(() => {
    createMock.mockReset();
    vi.useFakeTimers();
  });

  it("stops after bounded retries and surfaces a structured error instead of recursing", async () => {
    createMock.mockRejectedValue(Object.assign(new Error("rate limited"), { status: 429 }));

    const provider = new GroqProvider("fake-key");
    const promise = provider
      .analyzeIngredient("aqua", { found: false, score: null, concerns: [] }, [])
      .catch((e) => e);

    await vi.advanceTimersByTimeAsync(60_000);
    const err = await promise;

    vi.useRealTimers();

    expect(err).toBeInstanceOf(RateLimitExhaustedError);
    // initial + 3 retries, on the SAME model — an account-level rate limit
    // must not trigger the model-fallback loop (3 models x 4 calls)
    expect(createMock).toHaveBeenCalledTimes(4);
    const modelsUsed = createMock.mock.calls.map((c: any[]) => c[0].model);
    expect(new Set(modelsUsed).size).toBe(1);
  });
});

// ── Limits that waiting cannot clear fail at once (ai_design.md B5) ──────────

const TPD_MESSAGE =
  "Rate limit reached for model `openai/gpt-oss-120b` in organization `org_x` service tier `on_demand` on tokens per day (TPD): Limit 200000, Used 199990, Requested 3000. Please try again in 38m12s.";
const RPD_MESSAGE =
  "Rate limit reached for model `openai/gpt-oss-120b` in organization `org_x` on requests per day (RPD): Limit 1000, Used 1000, Requested 1.";
const TPM_MESSAGE =
  "Rate limit reached for model `openai/gpt-oss-120b` in organization `org_x` on tokens per minute (TPM): Limit 8000, Used 7900, Requested 3000. Please try again in 5s.";

function limitError(message: string, headers?: Record<string, string>) {
  return Object.assign(new Error(`429 ${message}`), {
    status: 429,
    error: { error: { message, type: "tokens", code: "rate_limit_exceeded" } },
    headers,
  });
}

describe("withRateLimitRetry - non-retryable limits", () => {
  it("x-should-retry: false throws after ONE attempt, without sleeping", async () => {
    const fn = vi.fn().mockRejectedValue(limitError(TPM_MESSAGE, { "x-should-retry": "false" }));
    const delays: number[] = [];
    const err = await withRateLimitRetry(fn, "TestProvider", { sleep: recordingSleep(delays) }).catch((e) => e);
    expect(err).toBeInstanceOf(RateLimitExhaustedError);
    expect(err.code).toBe("RATE_LIMITED");
    expect(err.status).toBe(429);
    expect(err.daily).toBe(false);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(delays).toEqual([]);
  });

  it("a spent DAILY token budget (TPD) throws after one attempt and says so", async () => {
    const fn = vi.fn().mockRejectedValue(limitError(TPD_MESSAGE));
    const delays: number[] = [];
    const err = await withRateLimitRetry(fn, "TestProvider", { sleep: recordingSleep(delays) }).catch((e) => e);
    expect(err).toBeInstanceOf(RateLimitExhaustedError);
    expect(err.daily).toBe(true);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(delays).toEqual([]);
  });

  it("a spent DAILY request budget (RPD) is the same", async () => {
    const fn = vi.fn().mockRejectedValue(limitError(RPD_MESSAGE));
    const err = await withRateLimitRetry(fn, "TestProvider", { sleep: async () => {} }).catch((e) => e);
    expect(err.daily).toBe(true);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("a Retry-After longer than the longest wait throws after one attempt and keeps it", async () => {
    const fn = vi.fn().mockRejectedValue(limitError(TPM_MESSAGE, { "retry-after": "3600" }));
    const delays: number[] = [];
    const err = await withRateLimitRetry(fn, "TestProvider", { sleep: recordingSleep(delays) }).catch((e) => e);
    expect(err).toBeInstanceOf(RateLimitExhaustedError);
    expect(err.retryAfterMs).toBe(3_600_000);
    expect(err.daily).toBe(false);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(delays).toEqual([]);
  });

  it("reads the headers of a fetch-style Headers object too", async () => {
    const headers = { get: (name: string) => (name === "x-should-retry" ? "false" : null) };
    const fn = vi.fn().mockRejectedValue(Object.assign(limitError(TPM_MESSAGE), { headers }));
    const err = await withRateLimitRetry(fn, "TestProvider", { sleep: async () => {} }).catch((e) => e);
    expect(err).toBeInstanceOf(RateLimitExhaustedError);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("a per-minute limit with a short Retry-After is still retried", async () => {
    const fn = vi.fn().mockRejectedValueOnce(limitError(TPM_MESSAGE, { "retry-after": "5" })).mockResolvedValue("ok");
    const delays: number[] = [];
    await expect(withRateLimitRetry(fn, "TestProvider", { sleep: recordingSleep(delays) })).resolves.toBe("ok");
    expect(delays).toEqual([5000]);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("isDailyLimit tells a daily budget from a per-minute one", () => {
    expect(isDailyLimit(limitError(TPD_MESSAGE))).toBe(true);
    expect(isDailyLimit(limitError(RPD_MESSAGE))).toBe(true);
    expect(isDailyLimit(limitError(TPM_MESSAGE))).toBe(false);
    expect(isDailyLimit(new Error("429 Too Many Requests"))).toBe(false);
    expect(isDailyLimit(undefined)).toBe(false);
  });
});

describe("GroqProvider under a spent daily budget", () => {
  beforeEach(() => {
    createMock.mockReset();
  });

  it("makes ONE request, no retries and no model hop", async () => {
    createMock.mockRejectedValue(limitError(TPD_MESSAGE));
    const provider = new GroqProvider("fake-key");
    const err = await provider.analyzeIngredient("aqua", { found: false, score: null, concerns: [] }, []).catch((e) => e);
    expect(err).toBeInstanceOf(RateLimitExhaustedError);
    expect(err.daily).toBe(true);
    expect(createMock).toHaveBeenCalledTimes(1);
  });
});
