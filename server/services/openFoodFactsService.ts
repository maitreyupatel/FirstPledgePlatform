/**
 * Open Food Facts + Open Beauty Facts integration.
 * Fetches products by category, sorted by scan popularity.
 * License: Open Database License (ODbL) — attribution required.
 * Docs: https://world.openfoodfacts.org/data
 *
 * Every request goes through ./offHttp (honest User-Agent, timeout, pacing,
 * one retry, classification of throttled vs genuinely empty answers).
 * Daily discovery works in numbered "slots" (one search page each), spends a
 * fixed per-host request budget, stops before a deadline, and reports every
 * request and slot to an optional onRecord callback (ingest_runs.detail).
 */

import { parseIngredients } from "../utils/ingredientParser.js";
import {
  OffHttpClient,
  OffHttpOptions,
  OffClassified,
  DiscoveryRecord,
  OffHost,
  OFF_ORIGIN,
  OBF_ORIGIN,
  SAL_ORIGIN,
} from "./offHttp.js";

export interface OFFProduct {
  id: string;
  barcode: string;
  name: string;
  brand: string;
  imageUrl: string;
  ingredientsText: string;
  categories: string;
  /** OFF/OBF category taxonomy tags, when the search asked for them. */
  categoryTags?: string[];
  source: "food" | "beauty";
}

interface OFFApiResponse {
  count: number;
  page: number;
  page_size: number;
  products: OFFApiProduct[];
}

interface OFFApiProduct {
  _id: string;
  code?: string;
  product_name?: string;
  product_name_en?: string;    // English product name (when available)
  brands?: string;
  image_front_url?: string;
  ingredients_text?: string;   // local language (may be French, German, etc.)
  ingredients_text_en?: string; // English translation — PREFER THIS
  categories?: string;
  categories_tags?: string[];
  countries_tags?: string[];
  product_type?: string;
  unique_scans_n?: number;
  completeness?: number;
}

const FOOD_API_BASE = OFF_ORIGIN;
const BEAUTY_API_BASE = OBF_ORIGIN;

// Categories to rotate through for daily auto-discovery
export const FOOD_CATEGORIES = [
  "en:beverages",
  "en:snacks",
  "en:dairy-products",
  "en:breakfast-cereals",
  "en:condiments",
  "en:sauces",
  "en:soups",
  "en:energy-drinks",
  "en:plant-based-foods",
  "en:fermented-foods",
];

// Beauty has no category list: a live probe found 1 eligible product under the
// configured cosmetic categories and 43 in the India-wide Open Beauty Facts
// top 300, so beauty discovery pages the India-wide search instead.

// NOTE: the hardcoded India barcode fallback pool was removed 2026-08-20.
// A live audit proved all 30 barcodes returned status:0 "product not found"
// on both OFF hosts (while known-good barcodes resolved fine) — the pool had
// never contributed a product and its failures were silent. Supply now comes
// entirely from budget-bounded category searches.

// NOTE: the former global (EU/US) fallback barcode pool was removed on purpose.
// FirstPledge is an India-context platform: every sourced product must be an
// Indian-market record. When the India search and India barcode pool are both
// exhausted, the correct behavior is to ingest nothing, not to backfill with
// foreign products.

// OFF's countries_tags is crowdsourced and sometimes wrong — foreign-market
// products (e.g. Moroccan dairy) appear under en:india. Brands verified as
// foreign-market during the 2026-07 catalog cleanup are denied at source.
// Indian arms of multinationals (Nestlé India, Kellogg's India, HUL) are NOT
// listed — their India-tagged records are legitimate.
const FOREIGN_BRAND_DENYLIST = /^(jaouda|lilia|hacendado|panzani|poulain|amora|elle\s*&\s*vire|m\.\s*asam|gemey|alpro|eucerin|bird'?s|lotus|barilla|evian|perrier|haribo|kinder|hollandia|chocolove|bragg)\b/i;

// Bare category terms that OFF contributors use as placeholder product names.
// A real product page needs a distinctive name ("Tata Salt", "Chocos"), not
// the category it belongs to.
const GENERIC_PRODUCT_NAME =
  /^(?:lip\s+|face\s+|body\s+|hair\s+)?(?:cleanser|soap|shampoo|conditioner|cream|lotion|balm|serum|toner|moisturi[sz]er|wash|gel|oil|butter|ghee|salt|sugar|milk|curd|yogurt|juice|biscuits?|cookies?|chips|namkeen|snacks?|bread|jam|honey|pickle|tea|coffee|water|oats|muesli|granola|cornflakes|cereals?|ketchup|sauce|noodles?|pasta|atta|flour|rice|dal|paneer|cheese|sunscreen|deodorant|perfume|toothpaste|vinegar|apple\s+cider\s+vinegar)$/i;

export interface OffServiceOptions
  extends Pick<OffHttpOptions, "fetchImpl" | "sleep" | "now" | "random" | "timeoutMs" | "contact"> {
  /** OFF_SAL_FALLBACK=false turns the Search-a-licious stand-in off (default: on). */
  salFallback?: boolean;
}

export interface DiscoveryLimits {
  /** Epoch ms. No request or wait starts within 3 s of it. */
  deadlineAt?: number;
  /** Per "host:kind" overrides of DISCOVERY_BUDGET (tests). */
  budget?: { [bucket: string]: number };
  /** Search labels to skip this run (slots that were dry twice in a row). */
  skipLabels?: string[];
}

/** Per-run request budget per "host:kind", retries included. One bucket per
 *  host, so a throttled OFF cannot use up OBF's turn. Each stays below OFF's
 *  documented per-IP limits (10 searches and 15 reads per minute) and below
 *  the rolling PER_MINUTE_CAP of the HTTP client. */
export const DISCOVERY_BUDGET: { [bucket: string]: number } = {
  "off:search": 4, // 2 categories with a retry each, or 4 answered pages
  "sal:search": 2, // stands in for a failing or cooling OFF only
  "obf:search": 2, // beauty slot plus one top-up page (or one retry)
  "off:read": 3,   // SAL candidates only
};

const PAGE_SIZE = 100;    // the anonymous maximum
const BEAUTY_PER_RUN = 1; // even days: one cosmetic slot first; more only if food is dry
const SEARCH_FIELDS = "_id,product_name,product_name_en,brands,image_front_url,ingredients_text,ingredients_text_en,categories,unique_scans_n,completeness";
const READ_FIELDS = "code,product_name,product_name_en,brands,image_front_url,ingredients_text,ingredients_text_en,categories,countries_tags,product_type,last_modified_t";
const SAL_FIELDS = "code,product_name,product_name_en,brands,image_front_url,ingredients_text,ingredients_text_en,categories,unique_scans_n,last_modified_t";
const TAXONOMY_TAG = /^en:[a-z0-9-]+$/;
const BARCODE = /^\d{8,14}$/;

// Evidence: 3 of the 46 eligible Open Beauty Facts India top-300 records are
// not cosmetics (Eno fruit salt x2, cod-liver-oil capsules). Never use
// en:incorrect-product-type or en:non-food-products as exclusions: OBF puts
// them on many genuine cosmetics.
const NON_COSMETIC_TAG = /^en:(medicine|medicines|drugs|dietary-supplements|food-supplements|supplements|fish-oils|codliver-fats|condoms|male-condoms|accessories|food-products|foods)$/;
const NON_COSMETIC_NAME = /\b(fruit\s+salt|antacid|capsules?|tablets?|syrup|condoms?)\b/i;

/** Day of the year in UTC (1 = Jan 1), so the rotation does not depend on the server's time zone. */
export function dayOfYearUtc(nowMs: number): number {
  return Math.floor((nowMs - Date.UTC(new Date(nowMs).getUTCFullYear(), 0, 0)) / 86400000);
}

/** Pure gate shared by every discovery path; null = eligible (before the DB duplicate check). */
export function candidateRejectReason(p: OFFProduct): string | null {
  // India baseline: GS1 company prefix 890 = registered in India. OFF's
  // en:india tag also catches imports (US/Korean brands stocked by Indian
  // retailers, e.g. Chocolove, Bragg), which are out of scope.
  if (!p.barcode || p.barcode.indexOf("890") !== 0) return "non890";
  // Showcase-quality gate: no real brand or name is not catalog material.
  if (!p.brand || /^unknown/i.test(p.brand) || /^unknown/i.test(p.name)) return "no_brand";
  // OFF country tags are crowdsourced; verified foreign-market brands are
  // denied even when tagged en:india.
  if (FOREIGN_BRAND_DENYLIST.test(p.brand.trim())) return "foreign_brand";
  // A bare category word ("cleanser", "Oats") or an all-lowercase placeholder
  // ("kissan fresh tomato") is a half-filled OFF record, not a product page.
  const nameTrim = p.name.trim();
  if (GENERIC_PRODUCT_NAME.test(nameTrim) || /^[a-z][a-z\s-]*$/.test(nameTrim)) return "generic_name";
  // A 1-item list makes a pointless safety report; a huge list (>35) is
  // almost always multi-language or OCR garbage that starves the analysis
  // budget for days without ever completing.
  const n = parseIngredients(p.ingredientsText).length;
  if (n < 2) return "few_ingredients";
  if (n > 35) return "too_many_ingredients";
  if (p.source === "beauty" && isNonCosmetic(p)) return "non_cosmetic";
  return null;
}

function isNonCosmetic(p: OFFProduct): boolean {
  const tags = p.categoryTags || [];
  for (let i = 0; i < tags.length; i++) {
    if (NON_COSMETIC_TAG.test(String(tags[i]).toLowerCase().replace(/\s+/g, "-"))) return true;
  }
  return NON_COSMETIC_NAME.test(p.name);
}

function query(params: { [k: string]: string }): string {
  return new URLSearchParams(params).toString();
}

export function offSearchUrl(category: string, page: number): string {
  if (!TAXONOMY_TAG.test(category)) throw new Error("bad taxonomy tag");
  return FOOD_API_BASE + "/api/v2/search?" + query({
    categories_tags: category,
    countries_tags: "en:india",
    fields: SEARCH_FIELDS,
    page_size: String(PAGE_SIZE),
    page: String(page),
    sort_by: "unique_scans_n",
  });
}

/** India-wide Open Beauty Facts search (no category filter). */
export function obfIndiaUrl(page: number): string {
  return BEAUTY_API_BASE + "/api/v2/search?" + query({
    countries_tags: "en:india",
    fields: SEARCH_FIELDS + ",categories_tags",
    page_size: String(PAGE_SIZE),
    page: String(page),
    sort_by: "unique_scans_n",
  });
}

export function salSearchUrl(category: string, page: number): string {
  // Constants only; the taxonomy check is defence in depth against Lucene query injection.
  if (!TAXONOMY_TAG.test(category)) throw new Error("bad taxonomy tag");
  return SAL_ORIGIN + "/search?" + query({
    q: 'categories:"' + category + '" AND countries:"en:india"',
    langs: "en",
    sort_by: "-unique_scans_n",
    page_size: String(PAGE_SIZE),
    page: String(page),
    fields: SAL_FIELDS,
  });
}

function offReadUrl(code: string): string {
  return FOOD_API_BASE + "/api/v2/product/" + code + "?fields=" + READ_FIELDS;
}

/** A string field of an untrusted OFF/SAL record: anything else reads as empty. */
function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function isIndiaFood(p: { countries_tags?: string[]; product_type?: string } | undefined): boolean {
  if (!p || !Array.isArray(p.countries_tags) || p.countries_tags.indexOf("en:india") < 0) return false;
  return !p.product_type || p.product_type === "food";
}

function foodLabel(category: string, page: number): string {
  return "food:" + category + ":p" + page;
}

interface SlotTally {
  label: string;
  eligible: number;
  gated: { [reason: string]: number };
  readsUsed: number;
  readsFailed: number;
}

function newTally(label: string): SlotTally {
  return { label: label, eligible: 0, gated: {}, readsUsed: 0, readsFailed: 0 };
}

function bump(t: SlotTally, reason: string): void {
  t.gated[reason] = (t.gated[reason] || 0) + 1;
}

/** State of one fetchDailyProducts call: what was collected, what was seen, and where records go. */
class DiscoveryRun {
  readonly collected: OFFProduct[] = [];
  /** Beauty candidates from the last OBF page that were not examined yet. */
  obfReserve: OFFProduct[] = [];
  readonly skip: { [label: string]: boolean } = {};
  private readonly seen: { [barcode: string]: boolean } = {};

  constructor(
    readonly count: number,
    readonly http: OffHttpClient,
    private readonly checkExists: ((name: string, brand: string, barcode: string) => Promise<boolean>) | undefined,
    private readonly emit: (r: DiscoveryRecord) => void,
    private readonly deadlineAt: number | undefined,
    private readonly now: () => number,
    skipLabels: string[] | undefined
  ) {
    const labels = skipLabels || [];
    for (let i = 0; i < labels.length; i++) this.skip[labels[i]] = true;
  }

  short(): boolean {
    return this.collected.length < this.count;
  }

  timeLeft(): boolean {
    return this.deadlineAt === undefined || this.now() < this.deadlineAt;
  }

  async exists(p: OFFProduct): Promise<boolean> {
    return !!this.checkExists && (await this.checkExists(p.name, p.brand, p.barcode));
  }

  /** Gates and the DB duplicate check in rank order; takes at most `quota`; returns the unexamined rest. */
  async collect(found: OFFProduct[], quota: number, t: SlotTally): Promise<OFFProduct[]> {
    let taken = 0;
    for (let i = 0; i < found.length; i++) {
      if (taken >= quota || !this.short() || !this.timeLeft()) return found.slice(i);
      const p = found[i];
      if (this.seen[p.barcode]) {
        bump(t, "repeat");
        continue;
      }
      this.seen[p.barcode] = true;
      const why = candidateRejectReason(p);
      if (why) {
        console.log(`[OFF] Skip "${p.name}" (${p.brand}) - ${why}`);
        bump(t, why);
        continue;
      }
      if (await this.exists(p)) {
        console.log(`[OFF] Skip "${p.name}" - already in DB`);
        bump(t, "in_db");
        continue;
      }
      this.collected.push(p);
      taken++;
      t.eligible++;
    }
    return [];
  }

  slot(t: SlotTally, via: OffHost, r: OffClassified, fallbackFrom?: string): void {
    const readsBroke = t.readsFailed > 0 && t.eligible === 0;
    this.emit({
      type: "slot",
      label: t.label,
      via: via,
      outcome: readsBroke ? "error" : r.outcome,
      reason: readsBroke ? "reads_failed" : r.reason,
      returned: r.items ? r.items.length : undefined,
      total: r.total,
      eligible: t.eligible,
      gated: t.gated,
      readsUsed: t.readsUsed,
      readsFailed: t.readsFailed,
      fallbackFrom: fallbackFrom,
    });
  }
}

export class OpenFoodFactsService {
  /** Service-level client for the public fetchBy* methods (scripts): User-Agent, timeout and pacing, no retry. */
  private readonly http: OffHttpClient;

  constructor(private readonly opts: OffServiceOptions = {}) {
    this.http = new OffHttpClient({
      fetchImpl: opts.fetchImpl,
      sleep: opts.sleep,
      now: opts.now,
      random: opts.random,
      timeoutMs: opts.timeoutMs,
      contact: opts.contact,
    });
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  /** Legacy fetch for the public fetchBy* methods: honest User-Agent, 10 s timeout, per-host spacing. */
  private async fetchWithTimeout(url: string): Promise<Response> {
    const host: OffHost = url.indexOf(OBF_ORIGIN) === 0 ? "obf" : "off";
    return this.http.fetchRaw(url, host, url.indexOf("/product/") >= 0 ? "read" : "search");
  }

  /**
   * Fetch products for daily cron ingestion. INDIA-ONLY sourcing.
   *
   * Food first: up to 3 of the 10 food categories (rotating daily, shallow
   * pages 1-3 by week), 100 products per page, skipping products already in
   * the DB so top-scanned repeats do not mask deeper results. Beauty is the
   * India-wide Open Beauty Facts search (cycling pages 1-3) behind a
   * non-cosmetic gate: one slot first on even days, only a spill-over on odd
   * days. Search-a-licious stands in for Open Food Facts only when OFF failed
   * or is cooling, never when OFF answered, even with nothing.
   *
   * Requests are paced per host and budgeted per host (DISCOVERY_BUDGET,
   * retries included), and nothing starts within 3 s of `limits.deadlineAt`.
   * Every request and slot is reported to `onRecord`, so an unanswered
   * search is told apart from a genuinely empty one. If everything is dry it
   * returns [] - an empty day beats backfilling with foreign-market products.
   *
   * @param checkExists - optional async fn; returns true if product is already in DB.
   *   Receives the barcode too: the same barcode under a different brand
   *   string ("sprite" vs "Coca-Cola") is the same product.
   * @param onRecord - optional telemetry sink (never allowed to break discovery).
   */
  async fetchDailyProducts(
    count: number = 2,
    checkExists?: (name: string, brand: string, barcode: string) => Promise<boolean>,
    onRecord?: (r: DiscoveryRecord) => void,
    limits: DiscoveryLimits = {}
  ): Promise<OFFProduct[]> {
    const emit = (r: DiscoveryRecord) => {
      if (!onRecord) return;
      try {
        onRecord(r);
      } catch (_e) {
        /* telemetry never breaks discovery */
      }
    };
    const doy = dayOfYearUtc(this.now());
    const beautyDay = doy % 2 === 0;
    // Shallow page cycling: India-scoped categories rarely have depth beyond
    // a few pages; deeper cycling returns empty pages for weeks.
    const basePage = (Math.floor(doy / 7) % 3) + 1;
    const obfPage = (Math.floor(doy / 14) % 3) + 1;
    const http = new OffHttpClient({
      fetchImpl: this.opts.fetchImpl,
      sleep: this.opts.sleep,
      now: this.opts.now,
      random: this.opts.random,
      timeoutMs: this.opts.timeoutMs,
      contact: this.opts.contact,
      onRecord: emit,
      deadlineAt: limits.deadlineAt,
      budget: Object.assign({}, DISCOVERY_BUDGET, limits.budget || {}),
    });
    const run = new DiscoveryRun(count, http, checkExists, emit, limits.deadlineAt, () => this.now(), limits.skipLabels);

    // Access is anonymous. The record says discovery started even when no
    // search can be sent (an expired deadline), so such a run is reported as
    // an error ("no search sent") and never mistaken for a record-less legacy one.
    emit({ type: "auth", state: "anonymous" });

    if (beautyDay) await this.beautySlot(run, obfPage, Math.min(count, BEAUTY_PER_RUN));
    await this.foodSlots(run, doy, basePage, 0, 3);
    if (run.short()) await this.beautySlot(run, beautyDay ? (obfPage % 3) + 1 : obfPage, count);
    if (run.short()) await this.foodSlots(run, doy, basePage, 3, FOOD_CATEGORIES.length);

    if (run.collected.length === 0) {
      // India-only sourcing: no global fallback. An empty day is preferable
      // to ingesting EU/US-market products into an India-context catalog.
      console.log("[OFF] No eligible India product this run - see ingest_runs.detail.discovery");
    }
    return run.collected;
  }

  private async foodSlots(run: DiscoveryRun, doy: number, basePage: number, from: number, to: number): Promise<void> {
    for (let c = from; c < to && c < FOOD_CATEGORIES.length && run.short() && run.timeLeft() && this.foodSlotPossible(run); c++) {
      const category = FOOD_CATEGORIES[(doy + c) % FOOD_CATEGORIES.length];
      const pages = basePage === 1 ? [1] : [basePage, 1];
      for (let i = 0; i < pages.length && run.short() && this.foodSlotPossible(run); i++) {
        if (run.skip[foodLabel(category, pages[i])]) continue; // dry twice in a row: no request, no record
        await this.foodSlot(run, category, pages[i]);
      }
    }
  }

  /** A food slot runs while OFF can be asked, or while OFF is cooling (403 or a long
   *  Retry-After) and SAL can stand in. OFF out of budget or time ends the food plan:
   *  SAL replaces a failing OFF, never a dry one. */
  private foodSlotPossible(run: DiscoveryRun): boolean {
    if (run.http.canSend("search", "off")) return true;
    return this.opts.salFallback !== false && run.http.isCooling("off") && run.http.canSend("search", "sal");
  }

  private async foodSlot(run: DiscoveryRun, category: string, page: number): Promise<void> {
    const label = foodLabel(category, page);
    const t = newTally(label);
    let off: OffClassified | null = null;
    if (run.http.canSend("search", "off")) {
      off = await run.http.request({ host: "off", kind: "search", url: offSearchUrl(category, page), label: label, page: page, pageSize: PAGE_SIZE });
      if (off.outcome === "ok" || off.outcome === "empty") {
        // Answered: genuine data or genuine emptiness.
        await run.collect(this.normalizeAll(off.items || [], "food"), run.count, t);
        run.slot(t, "off", off);
        return;
      }
      // Never sent (the deadline closed between the check and the start): OFF did
      // not fail, so nothing stands in for it and there is no slot to report.
      if (off.reason.indexOf("not_sent:") === 0) return;
    }
    const offWhy = off ? off.reason : "off_unavailable:" + run.http.unavailableReason("search", "off");
    if (this.opts.salFallback !== false && run.http.canSend("search", "sal")) {
      const s = await run.http.request({ host: "sal", kind: "search", url: salSearchUrl(category, page), label: label + ":sal", page: page, pageSize: PAGE_SIZE });
      if (s.outcome === "ok") await this.collectViaReads(run, s.items || [], t);
      run.slot(t, "sal", s, offWhy);
      return;
    }
    run.slot(t, "off", off || { outcome: "error", reason: offWhy, retryable: false });
  }

  /** SAL hits: cheap gates and barcode dedup on SAL data, then ONE authoritative OFF
   *  read per survivor (clean brand, fresh ingredients, India and food confirmed),
   *  then the full gates. */
  private async collectViaReads(run: DiscoveryRun, hits: any[], t: SlotTally): Promise<void> {
    for (let i = 0; i < hits.length && run.short() && run.timeLeft(); i++) {
      const h = hits[i] || {};
      const code = String(h.code || "");
      if (!BARCODE.test(code)) {
        bump(t, "unusable");
        continue;
      }
      const api: OFFApiProduct = {
        _id: code,
        product_name: h.product_name,
        product_name_en: h.product_name_en,
        ingredients_text: h.ingredients_text,
        ingredients_text_en: h.ingredients_text_en,
        image_front_url: h.image_front_url,
      };
      if (!this.isUsable(api)) {
        bump(t, "unusable");
        continue;
      }
      const pre = this.normalize(api, "food");
      // SAL brands are taxonomy ids ("xx:balaji-wafers"): a provisional brand for the gates and dedup only.
      const firstBrand = Array.isArray(h.brands) && h.brands.length > 0 ? String(h.brands[0]) : "";
      pre.brand = firstBrand.replace(/^[a-z]{2}:/, "").replace(/-/g, " ").trim();
      const why = candidateRejectReason(pre);
      if (why) {
        bump(t, why);
        continue;
      }
      if (await run.exists(pre)) {
        bump(t, "in_db"); // the barcode check needs no read
        continue;
      }
      if (!run.http.canSend("read", "off")) {
        // A read that was refused is a read that did not happen. With OFF
        // cooling (throttled or blocked) the SAL answer cannot be confirmed, so
        // the slot must not pass as an answered, dry one (slot() reports a slot
        // with failed reads and nothing eligible as an error).
        bump(t, run.http.isCooling("off") ? "read_unavailable" : "read_budget");
        t.readsFailed++;
        return;
      }
      const rd = await run.http.request({ host: "off", kind: "read", url: offReadUrl(code), label: t.label + ":read" });
      t.readsUsed++;
      if (rd.outcome === "empty") {
        bump(t, "read_not_found");
        continue;
      }
      if (rd.outcome !== "ok") {
        t.readsFailed++;
        continue;
      }
      const prod = (rd.items || [])[0] as OFFApiProduct;
      if (!isIndiaFood(prod)) {
        bump(t, "read_not_india_food");
        continue;
      }
      if (!this.isUsable(prod)) {
        bump(t, "unusable");
        continue;
      }
      await run.collect([this.normalize(Object.assign({}, prod, { _id: code }), "food")], run.count, t);
    }
  }

  private async beautySlot(run: DiscoveryRun, page: number, quota: number): Promise<void> {
    if (run.obfReserve.length > 0) {
      // Top-up from the page already fetched: no request.
      const tr = newTally("beauty:india:reserve");
      run.obfReserve = await run.collect(run.obfReserve, quota, tr);
      run.slot(tr, "obf", { outcome: "ok", reason: "reserve", retryable: false });
      if (!run.short()) return;
    }
    const label = "beauty:india:p" + page;
    if (run.skip[label]) return; // dry twice in a row: no request, no record
    if (!run.http.canSend("search", "obf")) return;
    const t = newTally(label);
    const r = await run.http.request({ host: "obf", kind: "search", url: obfIndiaUrl(page), label: label, page: page, pageSize: PAGE_SIZE });
    if (r.outcome === "ok") run.obfReserve = await run.collect(this.normalizeAll(r.items || [], "beauty"), quota, t);
    run.slot(t, "obf", r);
  }

  private normalizeAll(items: OFFApiProduct[], source: "food" | "beauty"): OFFProduct[] {
    // Every usable record, never sliced: pages are sorted by scan count, so the
    // top entries are exactly the ones most likely already ingested or
    // placeholder-named; slicing before the quality gates permanently hid
    // eligible products sitting just below them (this starved the cron for
    // days in Aug 2026).
    return items.filter((p) => this.isUsable(p)).map((p) => this.normalize(p, source));
  }

  async fetchByCategoryAndCountry(
    category: string,
    source: "food" | "beauty",
    countryTag: string,
    count: number = 5,
    page: number = 1
  ): Promise<OFFProduct[]> {
    const base = source === "beauty" ? BEAUTY_API_BASE : FOOD_API_BASE;
    const params = new URLSearchParams({
      categories_tags: category,
      countries_tags: countryTag,
      fields: "_id,product_name,product_name_en,brands,image_front_url,ingredients_text,ingredients_text_en,categories,unique_scans_n,completeness",
      page_size: String(Math.max(count * 4, 20)),
      page: String(page),
      sort_by: "unique_scans_n",
    });
    const url = `${base}/api/v2/search?${params}`;
    const res = await this.fetchWithTimeout(url);
    if (!res.ok) throw new Error(`OFF India API ${res.status}: ${category}`);
    const data = await res.json();
    // Return EVERY usable record — do not slice to `count` here (see normalizeAll).
    return (data.products ?? [])
      .filter((p: OFFApiProduct) => this.isUsable(p))
      .map((p: OFFApiProduct) => this.normalize(p, source));
  }

  async fetchByCategory(
    category: string,
    source: "food" | "beauty",
    count: number = 5,
    page: number = 1
  ): Promise<OFFProduct[]> {
    const base = source === "beauty" ? BEAUTY_API_BASE : FOOD_API_BASE;

    const params = new URLSearchParams({
      categories_tags: category,
      fields: "_id,product_name,product_name_en,brands,image_front_url,ingredients_text,ingredients_text_en,categories,unique_scans_n,completeness",
      page_size: String(count * 4),
      page: String(page),
      sort_by: "unique_scans_n",
    });
    const url = `${base}/api/v2/search?${params}`;

    const res = await this.fetchWithTimeout(url);

    if (!res.ok) {
      // Fallback to v1 search on failure
      return this.fetchByCategoryV1(category, source, count, page);
    }

    const data = await res.json();
    const products: OFFApiProduct[] = data.products ?? [];

    return products
      .filter((p) => this.isUsable(p))
      .slice(0, count)
      .map((p) => this.normalize(p, source));
  }

  private async fetchByCategoryV1(
    category: string,
    source: "food" | "beauty",
    count: number,
    page: number
  ): Promise<OFFProduct[]> {
    const base = source === "beauty" ? BEAUTY_API_BASE : FOOD_API_BASE;
    const url = `${base}/cgi/search.pl?action=process&tagtype_0=categories&tag_contains_0=contains&tag_0=${encodeURIComponent(category)}&json=1&page_size=${count * 4}&page=${page}&sort_by=unique_scans_n&fields=_id,product_name,product_name_en,brands,image_front_url,ingredients_text,ingredients_text_en,categories`;

    const res = await this.fetchWithTimeout(url);

    if (!res.ok) {
      throw new Error(`OFF API unavailable (${res.status}) for category: ${category}`);
    }

    const data: OFFApiResponse = await res.json();
    return (data.products || [])
      .filter((p) => this.isUsable(p))
      .slice(0, count)
      .map((p) => this.normalize(p, source));
  }

  async fetchByBarcode(barcode: string, source: "food" | "beauty" = "food"): Promise<OFFProduct | null> {
    const base = source === "beauty" ? BEAUTY_API_BASE : FOOD_API_BASE;
    const url = `${base}/api/v0/product/${barcode}.json`;

    const res = await this.fetchWithTimeout(url);

    if (!res.ok) return null;

    const data = await res.json();
    if (data.status !== 1 || !data.product) return null;

    const product: OFFApiProduct = { _id: barcode, ...data.product };
    if (!this.isUsable(product)) return null;

    return this.normalize(product, source);
  }

  private isUsable(p: OFFApiProduct): boolean {
    // OFF and SAL payloads are untrusted: a record that is not an object, or has
    // a non-string text field, costs that record, never the page or the run
    if (!p || typeof p !== "object") return false;
    const name = str(p.product_name_en).trim() || str(p.product_name).trim();
    // Accept if either English or local-language ingredient text is usable
    const textEn = str(p.ingredients_text_en).trim();
    const textLocal = str(p.ingredients_text).trim();
    const text = textEn || textLocal;
    if (!name || !text || text.length < 15) return false;
    const letterRatio = (text.match(/[a-zA-Z]/g) || []).length / text.length;
    if (letterRatio < 0.4) return false;
    if (!/[,;]/.test(text)) return false;
    return true;
  }

  private normalize(p: OFFApiProduct, source: "food" | "beauty"): OFFProduct {
    // Prefer English ingredient text — avoids French/German ingredient names on display
    const ingredientsText = str(p.ingredients_text_en).trim() || str(p.ingredients_text).trim();
    // Prefer English product name
    const name = this.cleanName(str(p.product_name_en).trim() || str(p.product_name).trim() || "Unknown Product");

    return {
      id: p._id,
      barcode: p._id,
      name,
      brand: this.cleanName(typeof p.brands === "string" ? p.brands : "Unknown Brand"),
      imageUrl: str(p.image_front_url),
      ingredientsText,
      categories: str(p.categories),
      categoryTags: Array.isArray(p.categories_tags) ? p.categories_tags : undefined,
      source,
    };
  }

  private cleanName(s: string): string {
    // OFF uses comma-separated for multiple brands — take first
    return s.split(",")[0].trim();
  }
}
