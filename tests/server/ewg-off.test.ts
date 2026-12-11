/**
 * EWG Skin Deep is off unless EWG_LOOKUP=true, and honest when on
 * (ai_design.md C3, C5).
 *
 * EWG answers automated clients with a Cloudflare challenge (403), so the
 * lookup cost two failed round trips per cosmetic ingredient and never
 * produced a score. It was also sent with a browser User-Agent, which is
 * impersonation. Now:
 *  - default: 0 requests, "not looked up" (found:false, the search URL as the
 *    source link), and the run records the layer as off;
 *  - EWG_LOOKUP=true: a challenge or a 403 is fatal after the first answer
 *    (no second request for the same ingredient, none for the next);
 *  - the User-Agent names this project and never contains "Mozilla".
 *
 * fetch is stubbed: no network.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EWGService } from "../../server/services/ewgService.js";
import { PipelineRun } from "../../server/services/pipelineRun.js";
import { HONEST_UA } from "../../server/utils/userAgent.js";

const ORIGINAL = process.env.EWG_LOOKUP;
const SEARCH_URL = (name: string) => `https://www.ewg.org/skindeep/search/?query=${encodeURIComponent(name)}`;

function page(status: number, body = "", headers: Record<string, string> = {}) {
  return { ok: status >= 200 && status < 300, status, headers: new Headers(headers), text: async () => body };
}

function stubFetch(answers: Array<() => unknown>) {
  let i = 0;
  const fetchMock = vi.fn(async (_url: unknown, _init?: unknown) => {
    const next = answers[Math.min(i, answers.length - 1)];
    i += 1;
    return next();
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const ewg = (run: PipelineRun) => run.toJSON().layers.ewg;

beforeEach(() => {
  delete process.env.EWG_LOOKUP;
});
afterEach(() => {
  vi.unstubAllGlobals();
  if (ORIGINAL === undefined) delete process.env.EWG_LOOKUP;
  else process.env.EWG_LOOKUP = ORIGINAL;
});

describe("EWG lookup is off by default", () => {
  it("makes 0 requests, returns found:false with the search URL, and the run records the layer as off", async () => {
    const fetchMock = stubFetch([() => page(200, "Hazard score: 3")]);
    const run = new PipelineRun("t");

    const data = await new EWGService().searchIngredient("retinol", run);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(data).toEqual({
      name: "retinol",
      score: null,
      dataAvailability: null,
      url: SEARCH_URL("retinol"),
      concerns: [],
      found: false,
    });
    expect(ewg(run).off).toBe(true);
    expect(ewg(run).calls).toBe(0);
  });

  it("works without a run too (callers that have none)", async () => {
    const fetchMock = stubFetch([() => page(200, "Hazard score: 3")]);
    const data = await new EWGService().searchIngredient("water");
    expect(data.found).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["false", "1", "TRUE", "yes", ""])("EWG_LOOKUP=%j is still off (only the exact string true switches it on)", async (value) => {
    process.env.EWG_LOOKUP = value;
    const fetchMock = stubFetch([() => page(200, "Hazard score: 3")]);
    await new EWGService().searchIngredient("retinol");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(EWGService.isEnabled()).toBe(false);
  });

  it("is read at call time: setting the variable after construction takes effect", async () => {
    const fetchMock = stubFetch([() => page(200, "Hazard score: 3")]);
    const service = new EWGService();
    await service.searchIngredient("retinol");
    expect(fetchMock).not.toHaveBeenCalled();

    process.env.EWG_LOOKUP = "true";
    const data = await service.searchIngredient("retinol");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(data).toMatchObject({ found: true, score: 3 });
  });
});

describe("EWG_LOOKUP=true", () => {
  beforeEach(() => {
    process.env.EWG_LOOKUP = "true";
  });

  it("a Cloudflare challenge is fatal at once: one request for the first ingredient, none for the next", async () => {
    const fetchMock = stubFetch([() => page(403, "challenge", { "cf-mitigated": "challenge" })]);
    const run = new PipelineRun("t");
    const service = new EWGService();

    const first = await service.searchIngredient("retinol", run);
    expect(first.found).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1); // the search-page request is not sent either
    expect(ewg(run).disabled).toMatchObject({ reason: "cf_challenge", status: 403, afterCalls: 1 });

    const second = await service.searchIngredient("water", run);
    expect(second).toMatchObject({ found: false, url: SEARCH_URL("water") });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(ewg(run)).toMatchObject({ calls: 1, failures: 1, skipped: 2, fallbacks: 2 });
  });

  it("a plain 403 is fatal too, with its own reason", async () => {
    stubFetch([() => page(403)]);
    const run = new PipelineRun("t");
    await new EWGService().searchIngredient("retinol", run);
    expect(ewg(run).disabled).toMatchObject({ reason: "http_403", status: 403 });
  });

  it("sends the honest User-Agent, never a browser one", async () => {
    const fetchMock = stubFetch([() => page(404), () => page(200, "<html>no results</html>")]);
    await new EWGService().searchIngredient("retinol");

    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const call of fetchMock.mock.calls) {
      const headers = (call[1] as { headers: Record<string, string>; signal?: unknown }).headers;
      expect(headers["User-Agent"]).toBe(HONEST_UA);
      expect(headers["User-Agent"]).not.toMatch(/mozilla/i);
      expect((call[1] as { signal?: unknown }).signal).toBeInstanceOf(AbortSignal);
    }
    expect(HONEST_UA).toMatch(/^FirstPledgePlatform\//);
    expect(HONEST_UA).not.toMatch(/mozilla|chrome|safari/i);
  });

  it("a 404 on the ingredient page is a miss, not a failure: the search page is tried and can score", async () => {
    stubFetch([
      () => page(404),
      () => page(200, '<a href="/skindeep/ingredients/12345-retinol">r</a> score: 4'),
    ]);
    const run = new PipelineRun("t");

    const data = await new EWGService().searchIngredient("retinol", run);

    expect(data).toMatchObject({ found: true, score: 4 });
    expect(ewg(run)).toMatchObject({ calls: 2, miss: 1, ok: 1, failures: 0, disabled: null });
  });

  it("a score on the ingredient page is ok and sends one request", async () => {
    const fetchMock = stubFetch([() => page(200, "<html>Hazard score: 2</html>")]);
    const run = new PipelineRun("t");

    const data = await new EWGService().searchIngredient("water", run);

    expect(data).toMatchObject({ found: true, score: 2 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(ewg(run)).toMatchObject({ calls: 1, ok: 1, failures: 0 });
  });

  it("three network failures in a row disable the layer; the reason is a short code, never the message", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed: connect ECONNREFUSED https://www.ewg.org/secret");
      }),
    );
    const run = new PipelineRun("t");
    const service = new EWGService();

    await service.searchIngredient("a", run); // direct page + search page = 2 failures
    await service.searchIngredient("b", run); // direct page = 3rd failure disables; no search request

    expect(ewg(run).disabled).toMatchObject({ reason: "network" });
    expect(JSON.stringify(run.toJSON())).not.toContain("ewg.org/secret");
  });
});
