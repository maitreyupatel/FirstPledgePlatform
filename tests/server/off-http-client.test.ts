/**
 * OffHttpClient: pacing, bounded retry, Retry-After, cooling, per-host budgets
 * and the discovery deadline. fetch, the clock and the random source are all
 * injected, so nothing here touches the network or really sleeps.
 */
import { describe, it, expect } from "vitest";
import {
  OffHttpClient,
  offUserAgent,
  MIN_GAP_MS,
  type DiscoveryRecord,
  type OffRequestRecord,
} from "../../server/services/offHttp";

const T0 = Date.UTC(2026, 11, 5, 9, 0, 0);
const J = { "content-type": "application/json" };
const HTML = { "content-type": "text/html" };
const WALL = "<html><title>Page accessible to users with an Open Food Facts account</title></html>";
const OFF_SEARCH = "https://world.openfoodfacts.org/api/v2/search?countries_tags=en%3Aindia&page=1";
const OBF_SEARCH = "https://world.openbeautyfacts.org/api/v2/search?countries_tags=en%3Aindia&page=1";

function fakeClock(start = T0) {
  let t = start;
  const sleeps: number[] = [];
  return {
    now: () => t,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      t += ms;
    },
    random: () => 0,
    sleeps,
  };
}

function res(status: number, body: unknown, headers: Record<string, string> = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return { status, ok: status >= 200 && status < 300, headers: new Headers(headers), text: async () => text };
}

const searchOk = () => res(200, { count: 1, products: [{ _id: "8901" }] }, J);
const spec = (host: "off" | "obf" | "sal", url: string, label = "x") => ({ host, kind: "search" as const, url, label });
const requests = (records: DiscoveryRecord[]) => records.filter((r): r is OffRequestRecord => r.type === "request");

describe("OffHttpClient - pacing", () => {
  it("starts requests to one host at least 2 s apart, and hosts do not delay each other", async () => {
    const clock = fakeClock();
    const starts: number[] = [];
    const fetchImpl = async () => {
      starts.push(clock.now() - T0);
      return searchOk();
    };
    const c = new OffHttpClient({ fetchImpl, sleep: clock.sleep, now: clock.now, random: clock.random });
    await c.request(spec("off", OFF_SEARCH, "a"));
    await c.request(spec("obf", OBF_SEARCH, "b"));
    await c.request(spec("off", OFF_SEARCH, "c"));
    expect(MIN_GAP_MS.off).toBe(2000);
    expect(starts).toEqual([0, 0, 2000]); // the OBF request between them cost the second OFF request nothing
    expect(clock.sleeps).toEqual([2000]);
  });

  it("a rolling cap of 8 searches per minute holds back the 9th (the scripts share this client)", async () => {
    const clock = fakeClock();
    const starts: number[] = [];
    const fetchImpl = async () => {
      starts.push(clock.now() - T0);
      return searchOk();
    };
    const c = new OffHttpClient({ fetchImpl, sleep: clock.sleep, now: clock.now, random: clock.random });
    for (let i = 0; i < 9; i++) await c.fetchRaw(OFF_SEARCH, "off", "search");
    expect(starts[7]).toBe(14_000);
    expect(starts[8]).toBe(60_000); // 60 s after the 1st, not 16 s
  });
});

describe("OffHttpClient - retry", () => {
  it("retries a 503 once after a 2 s backoff and records both attempts", async () => {
    const clock = fakeClock();
    const records: DiscoveryRecord[] = [];
    let n = 0;
    const fetchImpl = async () => (++n === 1 ? res(503, WALL, HTML) : searchOk());
    const c = new OffHttpClient({ fetchImpl, sleep: clock.sleep, now: clock.now, random: clock.random, onRecord: (r) => records.push(r) });
    const r = await c.request(spec("off", OFF_SEARCH));
    expect(r.outcome).toBe("ok");
    expect(n).toBe(2);
    expect(clock.sleeps).toEqual([2000]);
    expect(requests(records).map((x) => [x.attempt, x.outcome, x.reason])).toEqual([
      [1, "throttled", "anon_search_wall"],
      [2, "ok", "results"],
    ]);
  });

  it("gives up after one retry (two attempts in all)", async () => {
    const clock = fakeClock();
    let n = 0;
    const fetchImpl = async () => {
      n++;
      return res(503, WALL, HTML);
    };
    const c = new OffHttpClient({ fetchImpl, sleep: clock.sleep, now: clock.now, random: clock.random });
    const r = await c.request(spec("off", OFF_SEARCH));
    expect(n).toBe(2);
    expect(r).toMatchObject({ outcome: "throttled", reason: "anon_search_wall" });
  });

  it("does not retry a 404, and a 403 stops using the host for the rest of the run", async () => {
    const clock = fakeClock();
    let n = 0;
    const status = { v: 404 };
    const fetchImpl = async () => {
      n++;
      return res(status.v, "nope", HTML);
    };
    const c = new OffHttpClient({ fetchImpl, sleep: clock.sleep, now: clock.now, random: clock.random });
    expect((await c.request(spec("off", OFF_SEARCH))).reason).toBe("http_404");
    expect(n).toBe(1);
    status.v = 403;
    expect((await c.request(spec("off", OFF_SEARCH))).outcome).toBe("blocked");
    expect(n).toBe(2);
    expect(c.canSend("search", "off")).toBe(false);
    expect(c.isCooling("off")).toBe(true);
    expect(c.unavailableReason("search", "off")).toBe("http_403");
    const later = await c.request(spec("off", OFF_SEARCH));
    expect(later.reason).toBe("not_sent:http_403");
    expect(n).toBe(2);
    expect(c.canSend("search", "obf")).toBe(true); // cooling is per host
  });

  it("a Retry-After longer than 10 s means no retry and the host cools off", async () => {
    const clock = fakeClock();
    const records: DiscoveryRecord[] = [];
    let n = 0;
    const fetchImpl = async () => {
      n++;
      return res(429, "<html>too many</html>", { ...HTML, "retry-after": "60" });
    };
    const c = new OffHttpClient({ fetchImpl, sleep: clock.sleep, now: clock.now, random: clock.random, onRecord: (r) => records.push(r) });
    const r = await c.request(spec("off", OFF_SEARCH));
    expect(n).toBe(1);
    expect(r).toMatchObject({ outcome: "throttled", reason: "http_429" });
    expect(c.isCooling("off")).toBe(true);
    expect(requests(records)[0].retryAfterS).toBe(60);
    expect(clock.sleeps).toEqual([]);
  });

  it("honours a short Retry-After instead of the shorter backoff", async () => {
    const clock = fakeClock();
    let n = 0;
    const fetchImpl = async () => (++n === 1 ? res(429, "slow down", { ...HTML, "retry-after": "5" }) : searchOk());
    const c = new OffHttpClient({ fetchImpl, sleep: clock.sleep, now: clock.now, random: clock.random });
    expect((await c.request(spec("off", OFF_SEARCH))).outcome).toBe("ok");
    expect(clock.sleeps).toEqual([5000]);
  });

  it("a timeout is retried once and recorded as a timeout", async () => {
    const clock = fakeClock();
    const records: DiscoveryRecord[] = [];
    let n = 0;
    // never answers; rejects when the client aborts it
    const fetchImpl = (_url: string, init: any) =>
      new Promise<never>((_resolve, reject) => {
        n++;
        init.signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
    const c = new OffHttpClient({ fetchImpl, sleep: clock.sleep, now: clock.now, random: clock.random, timeoutMs: 15, onRecord: (r) => records.push(r) });
    const r = await c.request(spec("off", OFF_SEARCH));
    expect(n).toBe(2);
    expect(r).toMatchObject({ outcome: "error", reason: "timeout" });
    expect(requests(records).map((x) => x.status)).toEqual([null, null]);
  });
});

describe("OffHttpClient - deadline", () => {
  it("never starts a retry that would end within 3 s of the deadline", async () => {
    const clock = fakeClock();
    let n = 0;
    const fetchImpl = async () => {
      n++;
      return res(503, WALL, HTML);
    };
    // 2 s backoff + 3 s margin = 5 s needed; only 4 s left
    const c = new OffHttpClient({ fetchImpl, sleep: clock.sleep, now: clock.now, random: clock.random, deadlineAt: T0 + 4000 });
    const r = await c.request(spec("off", OFF_SEARCH));
    expect(n).toBe(1);
    expect(r.outcome).toBe("throttled");
    expect(clock.sleeps).toEqual([]);
  });

  it("does not wait out the host gap into the last 3 s before the deadline", async () => {
    const clock = fakeClock();
    let n = 0;
    const fetchImpl = async () => {
      n++;
      return searchOk();
    };
    // The first request starts at T0. The 2 s gap would start the second at
    // T0+2000, inside the 3 s margin of a T0+4000 deadline: it must not be sent.
    const c = new OffHttpClient({ fetchImpl, sleep: clock.sleep, now: clock.now, random: clock.random, deadlineAt: T0 + 4000 });
    await c.request(spec("off", OFF_SEARCH));
    const r = await c.request(spec("off", OFF_SEARCH));
    expect(n).toBe(1);
    expect(r).toMatchObject({ outcome: "error", reason: "not_sent:deadline" });
    expect(clock.sleeps).toEqual([]);
  });

  it("canSend counts the gap a request would first have to wait out, so it agrees with request", async () => {
    const clock = fakeClock();
    const c = new OffHttpClient({ fetchImpl: async () => searchOk(), sleep: clock.sleep, now: clock.now, random: clock.random, deadlineAt: T0 + 4000 });
    expect(c.canSend("search", "off")).toBe(true);
    await c.request(spec("off", OFF_SEARCH));
    expect(c.canSend("search", "off")).toBe(false); // the 2 s gap would start the next one inside the 3 s margin
    expect(c.unavailableReason("search", "off")).toBe("deadline");
    expect(c.canSend("search", "obf")).toBe(true); // another host has no gap to wait out
  });

  it("sends nothing once the deadline has passed, and says why", async () => {
    const clock = fakeClock();
    let n = 0;
    const fetchImpl = async () => {
      n++;
      return searchOk();
    };
    const c = new OffHttpClient({ fetchImpl, sleep: clock.sleep, now: clock.now, random: clock.random, deadlineAt: T0 - 1 });
    expect(c.canSend("search", "off")).toBe(false);
    const r = await c.request(spec("off", OFF_SEARCH));
    expect(n).toBe(0);
    expect(r).toMatchObject({ outcome: "error", reason: "not_sent:deadline" });
  });
});

describe("OffHttpClient - per-host budgets", () => {
  it("a given budget is an allow-list: the 3rd search is not sent, and neither is a host it does not name", async () => {
    const clock = fakeClock();
    let n = 0;
    const fetchImpl = async () => {
      n++;
      return searchOk();
    };
    const c = new OffHttpClient({ fetchImpl, sleep: clock.sleep, now: clock.now, random: clock.random, budget: { "off:search": 2 } });
    await c.request(spec("off", OFF_SEARCH));
    await c.request(spec("off", OFF_SEARCH));
    const third = await c.request(spec("off", OFF_SEARCH));
    const obf = await c.request(spec("obf", OBF_SEARCH));
    expect(n).toBe(2);
    expect(third.reason).toBe("not_sent:budget");
    expect(obf.reason).toBe("not_sent:budget");
    expect(c.canSend("search", "off")).toBe(false);
    expect(c.canSend("search", "obf")).toBe(false);
  });

  it("a retry spends budget: with one search left there is no retry and no pointless backoff sleep", async () => {
    const clock = fakeClock();
    let n = 0;
    const fetchImpl = async () => {
      n++;
      return res(503, WALL, HTML);
    };
    const c = new OffHttpClient({ fetchImpl, sleep: clock.sleep, now: clock.now, random: clock.random, budget: { "off:search": 1 } });
    const r = await c.request(spec("off", OFF_SEARCH));
    expect(n).toBe(1);
    expect(r.reason).toBe("anon_search_wall");
    expect(clock.sleeps).toEqual([]);
  });

  it("without a budget (the scripts) requests are unbounded; the rolling cap only delays them", async () => {
    const clock = fakeClock();
    let n = 0;
    const fetchImpl = async () => {
      n++;
      return searchOk();
    };
    const c = new OffHttpClient({ fetchImpl, sleep: clock.sleep, now: clock.now, random: clock.random });
    for (let i = 0; i < 12; i++) await c.request(spec("off", OFF_SEARCH));
    expect(n).toBe(12);
    expect(c.canSend("search", "off")).toBe(true);
  });

  it("separate hosts have separate budgets: a spent OFF budget does not block OBF", async () => {
    const clock = fakeClock();
    const fetchImpl = async () => searchOk();
    const c = new OffHttpClient({ fetchImpl, sleep: clock.sleep, now: clock.now, random: clock.random, budget: { "off:search": 1, "obf:search": 1 } });
    await c.request(spec("off", OFF_SEARCH));
    expect(c.canSend("search", "off")).toBe(false);
    expect(c.canSend("search", "obf")).toBe(true);
    expect((await c.request(spec("obf", OBF_SEARCH))).outcome).toBe("ok");
  });
});

describe("OffHttpClient - what is sent and what is recorded", () => {
  it("sends the honest User-Agent, asks for JSON and never follows redirects", async () => {
    const clock = fakeClock();
    const seen: any[] = [];
    const fetchImpl = async (url: string, init: any) => {
      seen.push({ url, init });
      return searchOk();
    };
    const c = new OffHttpClient({ fetchImpl, sleep: clock.sleep, now: clock.now, random: clock.random });
    await c.request(spec("off", OFF_SEARCH));
    expect(seen[0].init.method).toBe("GET");
    expect(seen[0].init.redirect).toBe("manual");
    expect(seen[0].init.headers["User-Agent"]).toBe(offUserAgent());
    expect(seen[0].init.headers["User-Agent"]).not.toContain("@");
    expect(seen[0].init.headers.Accept).toBe("application/json");
    expect(seen[0].init.headers.Cookie).toBeUndefined();
  });

  it("the legacy fetchRaw path (scripts) also sends the honest User-Agent", async () => {
    const clock = fakeClock();
    const seen: any[] = [];
    const fetchImpl = async (url: string, init: any) => {
      seen.push(init);
      return searchOk();
    };
    const c = new OffHttpClient({ fetchImpl, sleep: clock.sleep, now: clock.now, random: clock.random, contact: "ops@example.org" });
    await c.fetchRaw(OFF_SEARCH, "off", "search");
    expect(seen[0].headers["User-Agent"]).toBe("FirstPledgePlatform/1.1 (ops@example.org)");
  });

  it("records only allow-listed fields: never the URL, headers or body", async () => {
    const clock = fakeClock();
    const records: DiscoveryRecord[] = [];
    const url = OFF_SEARCH + "&secret=SHOULD_NOT_LEAK";
    const fetchImpl = async () => res(503, "<html>token=ALSO_SECRET " + WALL + "</html>", { ...HTML, "set-cookie": "session=NOPE" });
    const c = new OffHttpClient({ fetchImpl, sleep: clock.sleep, now: clock.now, random: clock.random, onRecord: (r) => records.push(r) });
    await c.request(spec("off", url, "food:en:snacks:p1"));
    const json = JSON.stringify(records);
    expect(json).not.toContain("SHOULD_NOT_LEAK");
    expect(json).not.toContain("ALSO_SECRET");
    expect(json).not.toContain("NOPE");
    expect(json).not.toContain("https://");
    const keys = Object.keys(requests(records)[0]).sort();
    expect(keys).toEqual(["attempt", "host", "kind", "label", "ms", "outcome", "reason", "retryAfterS", "returned", "status", "total", "type"].sort());
  });

  it("a record sink that throws never breaks the request", async () => {
    const clock = fakeClock();
    const fetchImpl = async () => searchOk();
    const c = new OffHttpClient({
      fetchImpl,
      sleep: clock.sleep,
      now: clock.now,
      random: clock.random,
      onRecord: () => {
        throw new Error("sink exploded");
      },
    });
    expect((await c.request(spec("off", OFF_SEARCH))).outcome).toBe("ok");
  });

  it("older test doubles with only { ok, json } are classified (ok maps to 200, not ok to 500)", async () => {
    const clock = fakeClock();
    const good = new OffHttpClient({ fetchImpl: async () => ({ ok: true, json: async () => ({ products: [{ _id: "1" }] }) }), sleep: clock.sleep, now: clock.now, random: clock.random });
    expect(await good.request(spec("off", OFF_SEARCH))).toMatchObject({ outcome: "ok", reason: "results" });
    const empty = new OffHttpClient({ fetchImpl: async () => ({ ok: true, json: async () => ({ products: [] }) }), sleep: clock.sleep, now: clock.now, random: clock.random });
    expect(await empty.request(spec("off", OFF_SEARCH))).toMatchObject({ outcome: "empty", reason: "empty_uncounted" });
    const bad = new OffHttpClient({ fetchImpl: async () => ({ ok: false }), sleep: clock.sleep, now: clock.now, random: clock.random });
    expect(await bad.request(spec("off", OFF_SEARCH))).toMatchObject({ outcome: "error", reason: "http_500" });
  });
});
