/**
 * /api/vet-ingredients hands back the source URL the pipeline chose (AI
 * pipeline design, PR-A C4).
 *
 * It used to pass every URL that was not a proper EWG ingredient page through
 * CitationService: a Google CSE first-hit lookup that replaced curated
 * registry URLs (EFSA, FDA) with an arbitrary search result or, when the
 * search failed, the EWG search page. A dead or revoked CSE key could only
 * ever produce the search page. The service and the overwrite are gone, and
 * with them one Google request per non-EWG ingredient per vet call.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { FSSAI_LABELLING_URL } from "../../server/services/genericDeclarations";

const EFSA_URL = "https://www.efsa.europa.eu/en/efsajournal/pub/4366";
const FDA_URL = "https://www.fda.gov/food/color-additives-questions-answers-consumers/color-additives-history";
const EWG_PAGE_URL = "https://www.ewg.org/skindeep/ingredients/704141-GLYCERIN/";
const CSE_HIT = "https://example.org/a-search-engine-first-hit";

const verdict = (name: string, sourceUrl: string) => ({
  name,
  status: "caution",
  rationale: "r",
  sourceUrl,
  confidence: 0.9,
});
const analyzeIngredientsMock = vi.fn(async (names: string[]) => {
  const urls: Record<string, string> = {
    tartrazine: EFSA_URL,
    amaranth: FDA_URL,
    glycerin: EWG_PAGE_URL,
    "spices and condiments": FSSAI_LABELLING_URL,
  };
  return names.map((n) => verdict(n, urls[n.toLowerCase()] ?? EFSA_URL));
});

vi.mock("../../server/storage/supabaseStorage.js", () => ({
  SupabaseStorage: class {
    async list() {
      return [];
    }
    async getById() {
      return null;
    }
  },
}));

vi.mock("../../server/services/aiVettingService.js", () => ({
  AIVettingService: class {
    analyzeIngredients(names: string[]) {
      return analyzeIngredientsMock(names);
    }
  },
}));

// A Google CSE that would happily answer: the old overwrite would take this hit.
const fetchMock = vi.fn(async (_url: unknown) => ({
  ok: true,
  status: 200,
  json: async () => ({ items: [{ link: CSE_HIT, title: "t", snippet: "s" }] }),
  text: async () => "",
}));

let app: any;
const auth = { Authorization: "Bearer test-admin-key" };

beforeAll(async () => {
  Object.assign(process.env, {
    NODE_ENV: "production",
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "service-key",
    ADMIN_API_KEY: "test-admin-key",
    AI_PROVIDER: "groq",
    GROQ_API_KEY: "test-groq-key", // truthy, so index.ts builds the (mocked) vetting service
    GOOGLE_API_KEY: "test-google-key", // both set: the old code built a CitationService
    GOOGLE_CX_ID: "test-cx-id",
  });
  delete process.env.SUPABASE_ANON_KEY; // force the API-key auth path
  vi.stubGlobal("fetch", fetchMock);

  vi.resetModules();
  ({ default: app } = await import("../../server/index.js"));
});

afterAll(() => {
  vi.unstubAllGlobals();
  delete process.env.GROQ_API_KEY;
  delete process.env.GOOGLE_API_KEY;
  delete process.env.GOOGLE_CX_ID;
});

describe("POST /api/vet-ingredients - source URLs", () => {
  it("returns the registry URLs the pipeline chose, never a search hit", async () => {
    fetchMock.mockClear();
    const res = await request(app)
      .post("/api/vet-ingredients")
      .set(auth)
      .send({ ingredientsText: "tartrazine, amaranth, glycerin, spices and condiments", productType: "food" });

    expect(res.status).toBe(200);
    const urls = Object.fromEntries(res.body.ingredients.map((i: any) => [i.name, i.sourceUrl]));
    expect(urls).toEqual({
      tartrazine: EFSA_URL,
      amaranth: FDA_URL,
      glycerin: EWG_PAGE_URL,
      "spices and condiments": FSSAI_LABELLING_URL,
    });
  });

  it("makes no Google Custom Search request for citations", async () => {
    fetchMock.mockClear();
    const res = await request(app)
      .post("/api/vet-ingredients")
      .set(auth)
      .send({ ingredientsText: "tartrazine, amaranth", productType: "food" });

    expect(res.status).toBe(200);
    const googleCalls = fetchMock.mock.calls.filter((c) => /googleapis\.com|customsearch/.test(String(c[0])));
    expect(googleCalls).toEqual([]);
  });

  it("CitationService no longer exists", () => {
    const file = fileURLToPath(new URL("../../server/services/citationService.ts", import.meta.url));
    expect(existsSync(file)).toBe(false);
  });
});
