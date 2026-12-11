/**
 * Daily product discovery (OpenFoodFactsService.fetchDailyProducts) against an
 * injected fetch, clock and sleep: nothing here touches the network or really
 * waits. Pins the access design: food first, India-wide Open Beauty Facts with
 * a non-cosmetic gate, Search-a-licious only for a failed OFF, per-host
 * budgets, a hard deadline, and a record of every slot.
 *
 * Dates (UTC): 2026-12-05 is day 339 (odd: food day), 2026-12-04 is day 338
 * (even: beauty day). The weekly page cycle makes -12/-13 page 2 and -19/-20
 * page 3, so the date matrix below covers both parities in all three weeks.
 */
import { describe, it, expect } from "vitest";
import {
  OpenFoodFactsService,
  DISCOVERY_BUDGET,
  FOOD_CATEGORIES,
  candidateRejectReason,
  dayOfYearUtc,
  offSearchUrl,
  obfIndiaUrl,
  salSearchUrl,
  type OFFProduct,
} from "../../server/services/openFoodFactsService";
import { PER_MINUTE_CAP, offUserAgent, type DiscoveryRecord, type OffSlotRecord } from "../../server/services/offHttp";
import { summarizeDiscovery, emptyRunVerdict } from "../../server/services/ingestTelemetry";

const ODD = Date.UTC(2026, 11, 5, 9, 0, 0);
const EVEN = Date.UTC(2026, 11, 4, 9, 0, 0);
const J = { "content-type": "application/json" };
const HTML = { "content-type": "text/html" };
const WALL = "<html><title>Page accessible to users with an Open Food Facts account - Open Food Facts</title></html>";

function fakeClock(start: number) {
  let t = start;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
    random: () => 0,
  };
}

function res(status: number, body: unknown, headers: Record<string, string> = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return { status, ok: status >= 200 && status < 300, headers: new Headers(headers), text: async () => text };
}

/** Records every call as { url, init, at } and answers through `impl`. */
function recorder(clock: { now: () => number }, impl: (url: string) => any) {
  const calls: Array<{ url: string; init: any; at: number }> = [];
  const fetchImpl = async (url: string, init: any) => {
    calls.push({ url: String(url), init, at: clock.now() });
    return impl(String(url));
  };
  return { calls, fetchImpl, urls: () => calls.map((c) => c.url) };
}

function service(t0: number, impl: (url: string) => any, extra: Record<string, unknown> = {}) {
  const clock = fakeClock(t0);
  const rec = recorder(clock, impl);
  const s = new OpenFoodFactsService({ sleep: clock.sleep, now: clock.now, random: clock.random, fetchImpl: rec.fetchImpl, ...extra } as any);
  return { s, clock, ...rec };
}

const startsWith = (prefix: string) => (u: string) => u.indexOf(prefix) === 0;
const OFF_SEARCH = startsWith("https://world.openfoodfacts.org/api/v2/search");
const OBF_SEARCH = startsWith("https://world.openbeautyfacts.org/api/v2/search");
const SAL_SEARCH = startsWith("https://search.openfoodfacts.org/search");
const OFF_READ = (u: string) => u.indexOf("/api/v2/product/") >= 0;
const count = (urls: string[], pred: (u: string) => boolean) => urls.filter(pred).length;
const slots = (records: DiscoveryRecord[]) => records.filter((r): r is OffSlotRecord => r.type === "slot");

const FOOD_TEXT = "wheat flour, sugar, edible vegetable oil, salt, milk solids";
function offProduct(code: string, name: string, brand: string, text = FOOD_TEXT, extra: object = {}) {
  return { _id: code, product_name_en: name, brands: brand, image_front_url: "https://images.openfoodfacts.org/x.jpg", ingredients_text_en: text, categories: "Misc", unique_scans_n: 500, ...extra };
}
const searchPage = (products: unknown[], total = products.length) => res(200, { count: total, page: 1, page_size: 100, products }, J);
const emptyPage = () => res(200, { count: 0, page: 1, page_size: 100, products: [] }, J);

describe("urls and constants", () => {
  it("search urls are India-scoped, ask for 100 per page, and reject non-taxonomy input", () => {
    const off = offSearchUrl("en:snacks", 2);
    expect(off).toContain("https://world.openfoodfacts.org/api/v2/search?");
    expect(off).toContain("categories_tags=en%3Asnacks");
    expect(off).toContain("countries_tags=en%3Aindia");
    expect(off).toContain("page_size=100");
    expect(off).toContain("page=2");
    expect(off).toContain("sort_by=unique_scans_n");
    const obf = obfIndiaUrl(1);
    expect(obf).toContain("https://world.openbeautyfacts.org/api/v2/search?");
    expect(obf).toContain("countries_tags=en%3Aindia");
    expect(obf).not.toContain("categories_tags=");
    expect(obf).toContain("categories_tags"); // asked for in fields, to feed the non-cosmetic gate
    const sal = salSearchUrl("en:snacks", 1);
    expect(sal).toContain("https://search.openfoodfacts.org/search?");
    expect(sal).toContain("countries%3A%22en%3Aindia%22");
    expect(() => offSearchUrl('en:snacks" OR 1=1', 1)).toThrow();
    expect(() => salSearchUrl("snacks", 1)).toThrow();
  });

  it("days are counted in UTC: 2026-12-05 is day 339", () => {
    expect(dayOfYearUtc(ODD)).toBe(339);
    expect(dayOfYearUtc(EVEN)).toBe(338);
  });

  it("budget pins: each host stays under OFF's per-IP limits, and under the rolling caps", () => {
    for (const key of Object.keys(DISCOVERY_BUDGET)) {
      if (key.indexOf(":search") > 0) expect(DISCOVERY_BUDGET[key]).toBeLessThan(10);
      if (key.indexOf(":read") > 0) expect(DISCOVERY_BUDGET[key]).toBeLessThan(15);
      expect(PER_MINUTE_CAP[key]).toBeDefined();
      expect(PER_MINUTE_CAP[key]).toBeGreaterThan(DISCOVERY_BUDGET[key]);
    }
    expect(DISCOVERY_BUDGET).toMatchObject({ "off:search": 4, "sal:search": 2, "obf:search": 2, "off:read": 3 });
  });
});

describe("candidateRejectReason", () => {
  const base: OFFProduct = { id: "8901", barcode: "8901234567890", name: "Masala Noodles", brand: "Maggi", imageUrl: "", ingredientsText: "wheat flour, salt, sugar, spices", categories: "", source: "food" };
  it("null for an eligible product; the first failing gate otherwise", () => {
    expect(candidateRejectReason(base)).toBeNull();
    expect(candidateRejectReason({ ...base, barcode: "0716270051526" })).toBe("non890");
    expect(candidateRejectReason({ ...base, brand: "Unknown Brand" })).toBe("no_brand");
    expect(candidateRejectReason({ ...base, brand: "Chocolove" })).toBe("foreign_brand");
    expect(candidateRejectReason({ ...base, name: "cleanser" })).toBe("generic_name");
    expect(candidateRejectReason({ ...base, name: "kissan fresh tomato" })).toBe("generic_name");
    expect(candidateRejectReason({ ...base, ingredientsText: "oats" })).toBe("few_ingredients");
    expect(candidateRejectReason({ ...base, ingredientsText: Array.from({ length: 40 }, (_v, i) => "item" + i).join(", ") })).toBe("too_many_ingredients");
  });
  it("non-cosmetic gate applies to beauty only, by tag or by name", () => {
    const beauty: OFFProduct = { ...base, source: "beauty", name: "Eno Fruit Salt", brand: "Eno", categoryTags: ["en:medicine"] };
    expect(candidateRejectReason(beauty)).toBe("non_cosmetic");
    expect(candidateRejectReason({ ...beauty, categoryTags: [], name: "SevenSeas Original Cod-liver Oil Capsules" })).toBe("non_cosmetic");
    expect(candidateRejectReason({ ...beauty, name: "Gentle Skin Cleanser", brand: "Cetaphil", categoryTags: ["en:incorrect-product-type", "en:non-food-products"] })).toBeNull();
    expect(candidateRejectReason({ ...base, categoryTags: ["en:medicine"] })).toBeNull(); // food is not gated by cosmetic tags
  });
});

describe("food day: OFF throttled, Search-a-licious stands in", () => {
  it("falls back to SAL after the OFF retry fails, confirms the candidate with one OFF read, and records it", async () => {
    const records: DiscoveryRecord[] = [];
    const t = service(ODD, (url) => {
      if (OFF_SEARCH(url)) return res(503, WALL, HTML);
      if (SAL_SEARCH(url)) {
        return res(200, { count: 2, page: 1, hits: [
          { code: "8901063139374", product_name: "BOURBON", brands: ["xx:britannia"], ingredients_text_en: "wheat flour, sugar, edible vegetable oil, cocoa solids, invert sugar syrup", image_front_url: "x" },
          { code: "8901063016873", product_name: "Britannia 50-50 Maska Chaska", brands: ["xx:britannia"], ingredients_text_en: FOOD_TEXT, image_front_url: "x" },
        ] }, J);
      }
      if (url.indexOf("/api/v2/product/8901063016873") >= 0) {
        return res(200, { status: 1, product: { code: "8901063016873", product_name: "Britannia 50-50 Maska Chaska", brands: "Britannia", ingredients_text_en: FOOD_TEXT, countries_tags: ["en:india"], product_type: "food", image_front_url: "https://images.openfoodfacts.org/images/products/890/106/301/6873/front_en.3.400.jpg" } }, J);
      }
      return emptyPage();
    });
    const found = await t.s.fetchDailyProducts(1, async (_n, _b, code) => code === "8901063139374", (r) => records.push(r), { deadlineAt: ODD + 56_000 });
    expect(found).toHaveLength(1);
    expect(found[0].brand).toBe("Britannia"); // from the OFF read, not the "xx:britannia" taxonomy id
    expect(count(t.urls(), OFF_SEARCH)).toBe(2);
    expect(count(t.urls(), SAL_SEARCH)).toBe(1);
    expect(count(t.urls(), OFF_READ)).toBe(1); // the barcode already in the database cost no read
    expect(t.urls().find(SAL_SEARCH)).toContain("countries%3A%22en%3Aindia%22");
    const salSlot = slots(records).find((s) => s.via === "sal");
    expect(salSlot).toMatchObject({ outcome: "ok", fallbackFrom: "anon_search_wall", eligible: 1 });
    expect(salSlot!.gated).toMatchObject({ in_db: 1 });
    const sum = summarizeDiscovery(records);
    expect(sum).toMatchObject({ fallbackUsed: true, failedSlots: 0 });
  });

  it("skips a SAL candidate whose OFF read is not an Indian food product", async () => {
    const hit = (code: string, name: string) => ({ code, product_name: name, brands: ["xx:acme"], ingredients_text_en: FOOD_TEXT, image_front_url: "x" });
    const t = service(ODD, (url) => {
      if (OFF_SEARCH(url)) return res(503, WALL, HTML);
      if (SAL_SEARCH(url)) return res(200, { count: 2, hits: [hit("8901000000011", "Acme Crunchy Bar"), hit("8901000000028", "Acme Beauty Gel")] }, J);
      if (url.indexOf("/api/v2/product/8901000000011") >= 0) return res(200, { status: 1, product: { code: "8901000000011", product_name: "Acme Crunchy Bar", brands: "Acme", ingredients_text_en: FOOD_TEXT, countries_tags: ["en:france"], product_type: "food" } }, J);
      if (url.indexOf("/api/v2/product/8901000000028") >= 0) return res(200, { status: 1, product: { code: "8901000000028", product_name: "Acme Beauty Gel", brands: "Acme", ingredients_text_en: FOOD_TEXT, countries_tags: ["en:india"], product_type: "beauty" } }, J);
      return emptyPage();
    });
    const records: DiscoveryRecord[] = [];
    const found = await t.s.fetchDailyProducts(1, undefined, (r) => records.push(r), { deadlineAt: ODD + 56_000 });
    expect(found).toEqual([]);
    const salSlot = slots(records).find((s) => s.via === "sal");
    expect(salSlot!.gated).toMatchObject({ read_not_india_food: 2 });
    expect(salSlot!.readsUsed).toBe(2);
  });

  it("an OFF answer of count 0 is a genuine empty: no SAL call, and the slot is not a failure", async () => {
    const records: DiscoveryRecord[] = [];
    const t = service(ODD, () => emptyPage());
    await t.s.fetchDailyProducts(2, undefined, (r) => records.push(r), { deadlineAt: ODD + 56_000 });
    expect(count(t.urls(), SAL_SEARCH)).toBe(0);
    const first = slots(records)[0];
    expect(first).toMatchObject({ via: "off", outcome: "empty", reason: "no_matches" });
    const verdict = emptyRunVerdict(summarizeDiscovery(records));
    expect(verdict).toEqual({ outcome: "no_candidates", legacy: false });
  });

  it("OFF answering in the older test-double shape (no count) is not a failure and sends no SAL call", async () => {
    const t = service(ODD, () => ({ ok: true, json: async () => ({ products: [] }) }));
    const found = await t.s.fetchDailyProducts(2);
    expect(found).toEqual([]);
    expect(count(t.urls(), SAL_SEARCH)).toBe(0);
  });
});

describe("failing everywhere", () => {
  it("every host answers 503: OFF 4, SAL 2, OBF 2 searches, no reads, OBF still tried, verdict error", async () => {
    const records: DiscoveryRecord[] = [];
    const t = service(ODD, (url) => (SAL_SEARCH(url) ? res(503, { detail: "down" }, J) : res(503, WALL, HTML)));
    const found = await t.s.fetchDailyProducts(2, undefined, (r) => records.push(r), { deadlineAt: ODD + 56_000 });
    expect(found).toEqual([]);
    expect(count(t.urls(), OFF_SEARCH)).toBe(4);
    expect(count(t.urls(), SAL_SEARCH)).toBe(2);
    expect(count(t.urls(), OBF_SEARCH)).toBe(2); // the one host that is not throttled still gets its turn
    expect(count(t.urls(), OFF_READ)).toBe(0);
    expect(t.clock.now()).toBeLessThanOrEqual(ODD + 56_000);
    const verdict = emptyRunVerdict(summarizeDiscovery(records));
    expect(verdict.outcome).toBe("error");
    expect(verdict.message).toMatch(/supply unknown, not exhausted/);
  });

  it("no request starts within 3 s of the discovery deadline", async () => {
    const t = service(ODD, () => res(503, WALL, HTML));
    await t.s.fetchDailyProducts(2, undefined, undefined, { deadlineAt: ODD + 10_000 });
    expect(t.calls.length).toBeGreaterThan(0);
    for (const c of t.calls) expect(c.at).toBeLessThanOrEqual(ODD + 10_000 - 3_000);
  });

  it("a deadline too near for the next host gap ends the food plan quietly: no SAL stand-in for an OFF that never failed", async () => {
    const records: DiscoveryRecord[] = [];
    const t = service(ODD, (url) => (SAL_SEARCH(url) ? res(200, { count: 0, page: 1, hits: [] }, J) : emptyPage()));
    // Two OFF pages fit (t=0 and t=2 s); a third would start at t=4 s, inside the 3 s margin of 6 s.
    const found = await t.s.fetchDailyProducts(2, undefined, (r) => records.push(r), { deadlineAt: ODD + 6_000 });
    expect(found).toEqual([]);
    expect(count(t.urls(), OFF_SEARCH)).toBe(2);
    expect(count(t.urls(), SAL_SEARCH)).toBe(0);
    expect(slots(records).filter((s) => s.outcome === "error" || s.reason.indexOf("not_sent") >= 0)).toEqual([]);
    expect(emptyRunVerdict(summarizeDiscovery(records))).toEqual({ outcome: "no_candidates", legacy: false });
    for (const c of t.calls) expect(c.at).toBeLessThanOrEqual(ODD + 6_000 - 3_000);
  });

  it("a deadline that has already passed sends nothing and leaves only the auth record: an error, not a dry day", async () => {
    const records: DiscoveryRecord[] = [];
    const t = service(ODD, () => emptyPage());
    const found = await t.s.fetchDailyProducts(2, undefined, (r) => records.push(r), { deadlineAt: ODD - 1 });
    expect(found).toEqual([]);
    expect(t.calls).toHaveLength(0);
    expect(records).toEqual([{ type: "auth", state: "anonymous" }]);
    const verdict = emptyRunVerdict(summarizeDiscovery(records));
    expect(verdict).toMatchObject({ outcome: "error", legacy: false });
    expect(verdict.message).toMatch(/no search sent/);
  });

  it("OFF answers 403: sent once and never again, SAL stands in for two slots, OBF still runs", async () => {
    const records: DiscoveryRecord[] = [];
    const t = service(ODD, (url) => {
      if (OFF_SEARCH(url)) return res(403, "<html>Forbidden</html>", HTML);
      if (SAL_SEARCH(url)) return res(200, { count: 0, page: 1, hits: [] }, J);
      return emptyPage();
    });
    await t.s.fetchDailyProducts(2, undefined, (r) => records.push(r), { deadlineAt: ODD + 56_000 });
    expect(count(t.urls(), OFF_SEARCH)).toBe(1);
    expect(count(t.urls(), SAL_SEARCH)).toBe(2);
    expect(count(t.urls(), OBF_SEARCH)).toBe(1);
    const sal = slots(records).filter((s) => s.via === "sal");
    expect(sal).toHaveLength(2);
    expect(sal[1].fallbackFrom).toBe("off_unavailable:http_403");
  });

  it("OFF_SAL_FALLBACK=false: no SAL request, food stops after OFF's budget, OBF still runs", async () => {
    const t = service(ODD, (url) => (OFF_SEARCH(url) ? res(503, WALL, HTML) : emptyPage()), { salFallback: false });
    await t.s.fetchDailyProducts(2, undefined, undefined, { deadlineAt: ODD + 56_000 });
    expect(count(t.urls(), SAL_SEARCH)).toBe(0);
    expect(count(t.urls(), OFF_SEARCH)).toBe(4);
    expect(count(t.urls(), OBF_SEARCH)).toBeGreaterThan(0);
  });

  it("a read that fails and leaves nothing eligible makes the slot a failure (reads_failed)", async () => {
    const records: DiscoveryRecord[] = [];
    const t = service(ODD, (url) => {
      if (OFF_SEARCH(url)) return res(503, WALL, HTML);
      if (SAL_SEARCH(url)) return res(200, { count: 1, hits: [{ code: "8901000000011", product_name: "Acme Crunchy Bar", brands: ["xx:acme"], ingredients_text_en: FOOD_TEXT, image_front_url: "x" }] }, J);
      if (OFF_READ(url)) return res(500, "boom", HTML);
      return emptyPage();
    });
    await t.s.fetchDailyProducts(1, undefined, (r) => records.push(r), { deadlineAt: ODD + 56_000 });
    const sal = slots(records).find((s) => s.via === "sal")!;
    expect(sal).toMatchObject({ outcome: "error", reason: "reads_failed", readsFailed: 1 });
  });

  it("OFF cooling refuses the confirming read: the SAL slot is a failure (reads_failed), not a dry answer", async () => {
    const records: DiscoveryRecord[] = [];
    const hit = { code: "8901000000011", product_name: "Acme Crunchy Bar", brands: ["xx:acme"], ingredients_text_en: FOOD_TEXT, image_front_url: "x" };
    const t = service(ODD, (url) => {
      if (OFF_SEARCH(url)) return res(403, "<html>Forbidden</html>", HTML); // blocked: OFF cools for the whole run
      if (SAL_SEARCH(url)) return res(200, { count: 1, hits: [hit] }, J);
      return emptyPage();
    });
    const found = await t.s.fetchDailyProducts(1, undefined, (r) => records.push(r), { deadlineAt: ODD + 56_000 });
    expect(found).toEqual([]);
    expect(count(t.urls(), OFF_READ)).toBe(0); // nothing is sent to a host that is cooling
    const sal = slots(records).filter((s) => s.via === "sal");
    expect(sal.length).toBeGreaterThan(0);
    expect(sal[0]).toMatchObject({ outcome: "error", reason: "reads_failed" });
  });
});

describe("beauty day: India-wide Open Beauty Facts", () => {
  const cosmetic = (name: string, brand: string, code: string, tags: string[] = []) => ({
    _id: code, product_name: name, brands: brand, image_front_url: "x",
    ingredients_text: "aqua, glycerin, cetearyl alcohol, niacinamide, phenoxyethanol", categories_tags: tags,
  });
  const obfPage = [
    cosmetic("Eno fruit salt", "Eno", "8901571010790", ["en:medicine"]),
    cosmetic("SevenSeas Original Cod-liver Oil Capsules", "SevenSeas", "8901089010763"),
    cosmetic("Gentle Skin Cleanser", "Cetaphil", "8906005274106", ["en:incorrect-product-type", "en:non-food-products"]),
    cosmetic("Turmeric Face Wash", "Himalaya", "8901138006143"),
  ];

  it("the first search is the India-wide OBF page (no category filter); non-cosmetics are gated out", async () => {
    const t = service(EVEN, (url) => (OBF_SEARCH(url) ? res(200, { count: 2336, page: 1, page_size: 100, products: obfPage }, J) : emptyPage()));
    const found = await t.s.fetchDailyProducts(2, undefined, undefined, { deadlineAt: EVEN + 56_000 });
    expect(t.calls[0].url.indexOf("https://world.openbeautyfacts.org/api/v2/search")).toBe(0);
    expect(t.calls[0].url).not.toContain("categories_tags=");
    expect(t.calls[0].url).toContain("countries_tags=en%3Aindia");
    expect(t.calls[0].url).toContain("page_size=100");
    const names = found.map((p) => p.name);
    expect(names).not.toContain("Eno fruit salt");
    expect(names).not.toContain("SevenSeas Original Cod-liver Oil Capsules");
    expect(names).toContain("Gentle Skin Cleanser"); // incorrect-product-type is NOT an exclusion signal
  });

  it("takes one beauty product first, then food, then tops up from the page already fetched (one OBF request)", async () => {
    const order: string[] = [];
    const t = service(EVEN, (url) => {
      if (OBF_SEARCH(url)) {
        order.push("obf");
        return res(200, { count: 2336, products: obfPage }, J);
      }
      if (OFF_SEARCH(url)) order.push("off");
      return emptyPage();
    });
    const found = await t.s.fetchDailyProducts(2, undefined, undefined, { deadlineAt: EVEN + 56_000 });
    expect(found.map((p) => p.name)).toEqual(["Gentle Skin Cleanser", "Turmeric Face Wash"]);
    expect(count(t.urls(), OBF_SEARCH)).toBe(1); // the second product came from the reserve, no second request
    expect(order[0]).toBe("obf");
    expect(order.indexOf("off")).toBeGreaterThan(0); // food ran between the beauty slot and the top-up
  });

  it("an unreadable (throttled) OBF page is a failed slot", async () => {
    const records: DiscoveryRecord[] = [];
    const t = service(EVEN, (url) => (OBF_SEARCH(url) ? res(503, WALL, HTML) : emptyPage()));
    await t.s.fetchDailyProducts(1, undefined, (r) => records.push(r), { deadlineAt: EVEN + 56_000 });
    expect(slots(records).filter((s) => s.via === "obf" && s.outcome === "throttled")).toHaveLength(1);
    expect(count(t.urls(), OBF_SEARCH)).toBe(2); // one attempt plus one retry: the whole OBF budget
  });
});

describe("invariants over every search", () => {
  it("every search is India-scoped and every request carries the honest User-Agent", async () => {
    const scenarios: Array<[number, (u: string) => any]> = [
      [ODD, () => res(503, WALL, HTML)],
      [EVEN, (u) => (SAL_SEARCH(u) ? res(503, { x: 1 }, J) : res(503, WALL, HTML))],
      [ODD, () => emptyPage()],
      [EVEN, () => emptyPage()],
    ];
    for (const [t0, impl] of scenarios) {
      const t = service(t0, impl);
      await t.s.fetchDailyProducts(2, undefined, undefined, { deadlineAt: t0 + 56_000 });
      expect(t.calls.length).toBeGreaterThan(0);
      for (const c of t.calls) {
        if (SAL_SEARCH(c.url)) expect(c.url).toContain("countries%3A%22en%3Aindia%22");
        else if (OFF_SEARCH(c.url) || OBF_SEARCH(c.url)) expect(c.url).toContain("countries_tags=en%3Aindia");
        expect(c.init.headers["User-Agent"]).toBe(offUserAgent());
        expect(c.init.headers["User-Agent"]).not.toContain("@");
        expect(c.init.headers.Cookie).toBeUndefined();
      }
    }
  });

  it("the legacy fetchBy* methods used by the scripts also send the honest User-Agent", async () => {
    const t = service(ODD, () => ({ ok: true, status: 200, json: async () => ({ status: 1, product: { ingredients_text_en: FOOD_TEXT, product_name: "Parle-G Gluco Biscuits", brands: "Parle" }, products: [] }) }));
    const p = await t.s.fetchByBarcode("8901719110672", "food");
    expect(p).toMatchObject({ barcode: "8901719110672", brand: "Parle" });
    await t.s.fetchByCategory("en:snacks", "food", 5, 1);
    expect(t.calls.length).toBe(2);
    for (const c of t.calls) expect(c.init.headers["User-Agent"]).toBe(offUserAgent());
  });
});

describe("skipping exhausted slots", () => {
  const todaysCategories = (t0: number) => {
    const doy = dayOfYearUtc(t0);
    return [0, 1, 2].map((c) => FOOD_CATEGORIES[(doy + c) % FOOD_CATEGORIES.length]);
  };

  it("a skipped label sends no request and leaves no slot record; the next category is searched instead", async () => {
    const [first, second] = todaysCategories(ODD);
    const records: DiscoveryRecord[] = [];
    const t = service(ODD, () => emptyPage());
    await t.s.fetchDailyProducts(1, undefined, (r) => records.push(r), { deadlineAt: ODD + 56_000, skipLabels: ["food:" + first + ":p1"] });
    expect(t.urls().some((u) => u.indexOf("categories_tags=" + encodeURIComponent(first)) >= 0)).toBe(false);
    expect(t.urls().some((u) => u.indexOf("categories_tags=" + encodeURIComponent(second)) >= 0)).toBe(true);
    expect(slots(records).map((s) => s.label)).not.toContain("food:" + first + ":p1");
    expect(slots(records).map((s) => s.label)).toContain("food:" + second + ":p1");
  });

  it("without skipLabels the first category is searched", async () => {
    const [first] = todaysCategories(ODD);
    const t = service(ODD, () => emptyPage());
    await t.s.fetchDailyProducts(1, undefined, undefined, { deadlineAt: ODD + 56_000 });
    expect(t.urls().some((u) => u.indexOf("categories_tags=" + encodeURIComponent(first)) >= 0)).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* The seven existing india-sourcing mocks, on both parities in each of */
/* the three weekly page cycles. The existing file runs on the real     */
/* clock, so without this matrix CI would only ever see one date.       */
/* ------------------------------------------------------------------ */
const DATES: Array<[string, number]> = [
  ["2026-12-04 even, page 1", Date.UTC(2026, 11, 4, 9)],
  ["2026-12-05 odd, page 1", Date.UTC(2026, 11, 5, 9)],
  ["2026-12-12 even, page 2", Date.UTC(2026, 11, 12, 9)],
  ["2026-12-13 odd, page 2", Date.UTC(2026, 11, 13, 9)],
  ["2026-12-19 odd, page 3", Date.UTC(2026, 11, 19, 9)],
  ["2026-12-20 even, page 3", Date.UTC(2026, 11, 20, 9)],
];
const ok = (products: unknown[]) => ({ ok: true, json: async () => ({ products }) });
const notFound = () => ({ ok: true, json: async () => ({ status: 0 }) });

describe.each(DATES)("existing sourcing expectations on %s", (_name, t0) => {
  const imgProduct = (name: string, brand: string, code: string, ingredients: string) => offProduct(code, name, brand, ingredients);

  it("exhausted: returns [] with every search India-scoped and no SAL call (an answer without count is not a failure)", async () => {
    const t = service(t0, (u) => (u.indexOf("/api/v2/search") >= 0 ? ok([]) : notFound()));
    expect(await t.s.fetchDailyProducts(2)).toEqual([]);
    const searches = t.urls().filter((u) => u.indexOf("/api/v2/search") >= 0);
    expect(searches.length).toBeGreaterThan(0);
    for (const u of searches) expect(u).toContain("countries_tags=en%3Aindia");
    expect(count(t.urls(), SAL_SEARCH)).toBe(0);
  });

  it("finds the food product when only the food host has data", async () => {
    const milk = offProduct("8901030700001", "Toned Milk", "Amul Fresh", "Toned milk, vitamin A, vitamin D, stabilizer");
    const t = service(t0, (u) => (u.indexOf("world.openfoodfacts.org/api/v2/search") >= 0 ? ok([milk]) : u.indexOf("/api/v2/search") >= 0 ? ok([]) : notFound()));
    const found = await t.s.fetchDailyProducts(1);
    expect(found.length).toBeGreaterThan(0);
    expect(found[0].brand).toBe("Amul Fresh");
  });

  it("a malformed record (null, non-string fields) costs that record, not the page or the run", async () => {
    const milk = offProduct("8901030700001", "Toned Milk", "Amul Fresh", "Toned milk, vitamin A, vitamin D, stabilizer");
    const bad: unknown[] = [
      null,
      7,
      "x",
      { _id: "8901030700002", product_name_en: 123, ingredients_text_en: ["a, b"], brands: ["Britannia"] },
      { _id: "8901030700003", product_name: {}, ingredients_text: 5, image_front_url: 9, categories: 1 },
    ];
    const t = service(t0, (u) => (u.indexOf("world.openfoodfacts.org/api/v2/search") >= 0 ? ok(bad.concat([milk])) : u.indexOf("/api/v2/search") >= 0 ? ok([]) : notFound()));
    const found = await t.s.fetchDailyProducts(1);
    expect(found.map((p) => p.brand)).toContain("Amul Fresh");
  });

  it("does not let gated top-of-page products hide an eligible one below them (OBF holds it; OFF and SAL stay unused)", async () => {
    const lip = "diisostearyl malate, hydrogenated polyisobutene, phytosteryl macadamiate, polyglyceryl-2 triisostearate, microcrystalline wax";
    const inDb = imgProduct("Eva Mosturizing Lip Balm Orange", "Eva", "8901111111100", lip);
    const generic = imgProduct("Lip Balm", "himalaya", "8901111111101", lip);
    const eligible = imgProduct("rom&nd Glasting Melting Balm - 06 Kaya Fig", "rom&nd", "8901111111102", lip);
    const t = service(t0, (u) => (u.indexOf("world.openbeautyfacts.org/api/v2/search") >= 0 ? ok([inDb, generic, eligible]) : u.indexOf("/api/v2/search") >= 0 ? ok([]) : notFound()));
    const found = await t.s.fetchDailyProducts(2, async (name) => /^eva mosturizing/i.test(name.trim()));
    expect(found.map((p) => p.name)).toContain("rom&nd Glasting Melting Balm - 06 Kaya Fig");
    expect(count(t.urls(), SAL_SEARCH)).toBe(0); // OFF answered, so no stand-in
    expect(count(t.urls(), OFF_SEARCH)).toBeLessThanOrEqual(4);
  });

  it("skips all-lowercase placeholder names and thin ingredient lists", async () => {
    const t = service(t0, (u) => (u.indexOf("world.openfoodfacts.org/api/v2/search") >= 0
      ? ok([
          imgProduct("kissan fresh tomato", "Kissan", "8901111111110", "tomato paste, sugar, salt, spice extracts"),
          imgProduct("Oats", "Pepsico", "8901111111111", "oats"),
          imgProduct("Quaker Oats Masala Magic", "Pepsico", "8901111111112", "oats, salt, sugar, onion powder, turmeric"),
        ])
      : u.indexOf("/api/v2/search") >= 0 ? ok([]) : notFound()));
    const names = (await t.s.fetchDailyProducts(3)).map((p) => p.name);
    expect(names).toContain("Quaker Oats Masala Magic");
    expect(names).not.toContain("kissan fresh tomato");
    expect(names).not.toContain("Oats");
  });

  it("skips generic placeholder names but keeps distinctive ones", async () => {
    const text = "water, glycerin, salt, sugar, citric acid";
    const t = service(t0, (u) => (u.indexOf("world.openfoodfacts.org/api/v2/search") >= 0
      ? ok([imgProduct("cleanser", "moisoft", "8901111111111", text), imgProduct("lip balm", "himalaya", "8902222222222", text), imgProduct("Chocos", "Kellogg's", "8903333333333", text)])
      : u.indexOf("/api/v2/search") >= 0 ? ok([]) : notFound()));
    const names = (await t.s.fetchDailyProducts(3)).map((p) => p.name);
    expect(names).toContain("Chocos");
    expect(names).not.toContain("cleanser");
    expect(names).not.toContain("lip balm");
  });

  it("returns India search results when available", async () => {
    const parle = imgProduct("Parle-G Original Gluco Biscuits", "Parle", "8901719110672", "Wheat flour, sugar, refined palm oil, invert sugar syrup, salt");
    const t = service(t0, (u) => (u.indexOf("/api/v2/search") >= 0 && u.indexOf("countries_tags=en%3Aindia") >= 0 ? ok([parle, parle]) : ok([])));
    const found = await t.s.fetchDailyProducts(2);
    expect(found.length).toBeGreaterThan(0);
    expect(found[0].brand).toBe("Parle");
  });

  it("keeps the GS1 890 (India) gate", async () => {
    const cocoa = "cocoa liquor, sugar, cocoa butter, crystallized ginger, soy lecithin";
    const t = service(t0, (u) => (u.indexOf("world.openfoodfacts.org/api/v2/search") >= 0
      ? ok([
          imgProduct("Ginger Crystallized In Dark Chocolate", "Chocolove", "0716270051526", cocoa),
          imgProduct("Organic Apple Cider Vinegar", "Bragg", "0074305001321", cocoa),
          imgProduct("Bournville Rich Cocoa 70%", "Cadbury India", "8901233037560", cocoa),
        ])
      : u.indexOf("/api/v2/search") >= 0 ? ok([]) : notFound()));
    const names = (await t.s.fetchDailyProducts(3)).map((p) => p.name);
    expect(names).toContain("Bournville Rich Cocoa 70%");
    expect(names).not.toContain("Ginger Crystallized In Dark Chocolate");
    expect(names).not.toContain("Organic Apple Cider Vinegar");
  });
});
