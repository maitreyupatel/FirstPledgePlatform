/**
 * Google Custom Search is optional and sticky (ai_design.md C1, C5).
 *
 *  - No keys: no request at all, and the run says the layer is off.
 *  - A dead key or a spent quota (400/401/403/404/429): ONE request, then the
 *    layer is off for the rest of the run and for the warm instance. Before,
 *    every ingredient cost up to three more requests that failed the same way.
 *  - Transient failures (5xx, timeout, network): off after three in a row; any
 *    answer with data resets the count.
 *  - Every request carries an 8 s timeout; a timeout is a transient failure.
 *  - Nothing that reaches telemetry or the console carries the key or the URL.
 *
 * fetch is stubbed and the keys are dummy strings: no network, no real key.
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { ResearchService } from "../../server/services/researchService.js";
import { PipelineRun } from "../../server/services/pipelineRun.js";

const KEY = "DUMMY-KEY-0000";
const CX = "DUMMY-CX-0000";
const NAMES = ["aqua", "glycerin", "sorbitol"];
const HIT = { items: [{ link: "https://example.org/a", title: "Aqua safety", snippet: "aqua is water" }] };

function reply(status: number, body: unknown = {}) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

/** Stub fetch with a fixed list of answers, then repeat the last one. */
function stubFetch(answers: Array<() => unknown | Promise<unknown>>) {
  let i = 0;
  const fetchMock = vi.fn(async (_url: unknown, _init?: unknown) => {
    const next = answers[Math.min(i, answers.length - 1)];
    i += 1;
    return next();
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const cse = (run: PipelineRun) => run.toJSON().layers.cse;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("keys unset", () => {
  it("makes no request for three ingredients and records the layer as off", async () => {
    const fetchMock = stubFetch([() => reply(200, HIT)]);
    const run = new PipelineRun("t");
    const service = new ResearchService(undefined, undefined);

    for (const name of NAMES) expect(await service.searchIngredient(name, "food", run)).toEqual([]);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(cse(run).off).toBe(true);
    expect(cse(run).calls).toBe(0);
  });
});

describe.each([400, 401, 403, 404])("a %i answer (dead or revoked key, wrong engine id)", (status) => {
  it("costs ONE request in total for three food ingredients and says why", async () => {
    const fetchMock = stubFetch([() => reply(status, { error: { status: "INVALID_ARGUMENT", message: "body text" } })]);
    const run = new PipelineRun("t");
    const service = new ResearchService(KEY, CX);

    for (const name of NAMES) expect(await service.searchIngredient(name, "food", run)).toEqual([]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(cse(run).disabled).toMatchObject({ reason: `http_${status}`, status, afterCalls: 1 });
    // Wanted but not sent: the rest of ingredient 1's plan, then ingredients 2 and 3
    expect(cse(run)).toMatchObject({ calls: 1, failures: 1, skipped: 3, fallbacks: 3 });
  });
});

describe("a spent quota (429)", () => {
  it("is fatal at once: one request, then nothing", async () => {
    const fetchMock = stubFetch([() => reply(429, { error: { message: "Quota exceeded" } })]);
    const run = new PipelineRun("t");
    const service = new ResearchService(KEY, CX);

    for (const name of NAMES) await service.searchIngredient(name, "food", run);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(cse(run).disabled).toMatchObject({ reason: "http_429", status: 429 });
  });
});

describe("a caller without a run (OPEN_GATE)", () => {
  it("still stops the warm instance after a 400: the next call makes 0 requests", async () => {
    const fetchMock = stubFetch([() => reply(400, { error: { status: "INVALID_ARGUMENT" } })]);
    const service = new ResearchService(KEY, CX);

    await service.searchIngredient("aqua", "food");
    const before = fetchMock.mock.calls.length;
    expect(before).toBeGreaterThan(0);

    expect(await service.searchIngredient("glycerin", "food")).toEqual([]);
    expect(fetchMock.mock.calls.length).toBe(before);
  });
});

describe("transient failures", () => {
  it("503, 503, 503 disables the layer after the third; the next ingredient sends nothing", async () => {
    const fetchMock = stubFetch([() => reply(503)]);
    const run = new PipelineRun("t");
    const service = new ResearchService(KEY, CX);

    await service.searchIngredient("aqua", "food", run);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(cse(run).disabled).toMatchObject({ reason: "http_5xx", status: 503, afterCalls: 3 });

    await service.searchIngredient("glycerin", "food", run);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(cse(run).skipped).toBe(1);
  });

  it("503 then 200 resets the streak: two 503s later the layer is still on", async () => {
    // food plan = 3 requests per ingredient: [503, hit, 503] then [503, hit, hit]
    const fetchMock = stubFetch([
      () => reply(503),
      () => reply(200, HIT),
      () => reply(503),
      () => reply(503),
      () => reply(200, HIT),
      () => reply(200, HIT),
    ]);
    const run = new PipelineRun("t");
    const service = new ResearchService(KEY, CX);

    await service.searchIngredient("aqua", "food", run);
    await service.searchIngredient("glycerin", "food", run);

    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(cse(run)).toMatchObject({ calls: 6, ok: 3, failures: 3, disabled: null, skipped: 0 });
  });

  it("every request carries an abort signal; a TimeoutError counts as a transient failure with reason timeout", async () => {
    const signals: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: unknown, init?: unknown) => {
        signals.push((init as { signal?: unknown } | undefined)?.signal);
        throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
      }),
    );
    const run = new PipelineRun("t");
    const service = new ResearchService(KEY, CX);

    await service.searchIngredient("aqua", "food", run);

    expect(signals).toHaveLength(3);
    signals.forEach((s) => expect(s).toBeInstanceOf(AbortSignal));
    expect(ResearchService.TIMEOUT_MS).toBe(8_000);
    expect(cse(run).failures).toBe(3);
    expect(cse(run).disabled).toMatchObject({ reason: "timeout", status: null });
  });

  it("a network failure is transient with reason network", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      }),
    );
    const run = new PipelineRun("t");
    const service = new ResearchService(KEY, CX);

    await service.searchIngredient("aqua", "cosmetic", run);

    expect(cse(run).disabled).toMatchObject({ reason: "network" });
  });
});

describe("outcomes with data", () => {
  it("a hit is ok and a search with no items is a miss; neither disables anything", async () => {
    stubFetch([() => reply(200, HIT), () => reply(200, { items: [] }), () => reply(200, {})]);
    const run = new PipelineRun("t");
    const service = new ResearchService(KEY, CX);

    const results = await service.searchIngredient("aqua", "food", run);

    expect(results).toHaveLength(1);
    expect(cse(run)).toMatchObject({ calls: 3, ok: 1, miss: 2, failures: 0, disabled: null });
  });
});

describe("secrets stay out of telemetry and logs", () => {
  it("neither the key nor the URL reaches run.toJSON() or the console", async () => {
    const spies = (["log", "warn", "error", "debug", "info"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    // Node's own error text can carry the request URL: it must not be passed on
    const fetchMock = stubFetch([() => reply(503)]);
    fetchMock.mockImplementationOnce(async () => {
      throw new TypeError(`fetch failed https://www.googleapis.com/customsearch/v1?key=${KEY}&cx=${CX}`);
    });
    const run = new PipelineRun("t");
    const service = new ResearchService(KEY, CX);

    await service.searchIngredient("aqua", "food", run);
    await service.searchIngredient("glycerin", "food", run);

    const telemetry = JSON.stringify(run.toJSON());
    const logged = spies.map((s) => JSON.stringify(s.mock.calls)).join("\n");
    for (const text of [telemetry, logged]) {
      expect(text).not.toContain("key=");
      expect(text).not.toContain("googleapis");
      expect(text).not.toContain(KEY);
      expect(text).not.toContain(CX);
    }
  });
});
