/**
 * Ingredient "source" links (trust UI, Dec 2026).
 *
 * 74% of the links on published products (482 of 649, DB backup
 * 2026-12-04) open search results on USDA FoodData Central or EWG Skin Deep.
 * They were labelled "View Research Citation". shared/citations.ts tells a
 * search from a real reference so the UI can say which is which.
 */
import { describe, it, expect } from "vitest";
import { classifyCitation, isSearchCitation } from "../../shared/citations";

describe("classifyCitation: every URL shape stored in the database", () => {
  const cases: Array<[string, string, string]> = [
    ["https://fdc.nal.usda.gov/food-search?query=Oleoresin%20Chilli", "search", 'USDA FoodData Central search: "Oleoresin Chilli"'],
    ["https://www.ewg.org/skindeep/search/?query=Oxothiazolidine", "search", 'EWG Skin Deep search: "Oxothiazolidine"'],
    ["https://www.efsa.europa.eu/en/efsajournal/pub/3779", "regulatory", "EFSA scientific opinion"],
    ["https://www.fda.gov/food/food-additives-petitions/food-additive-status-list", "regulatory", "U.S. FDA Food Additive Status List"],
    ["https://www.fda.gov/food/generally-recognized-safe-gras/gras-notice-inventory", "regulatory", "U.S. FDA page"],
    ["https://www.fda.gov/files/food/published/GRAS-Notice-000688---Sodium-thiocyanate.pdf", "regulatory", "U.S. FDA document (PDF)"],
    ["https://fssai.gov.in/upload/uploadfiles/files/Comp_Labelling%20Display_Version%20VII_03042025.pdf", "regulatory", "FSSAI document (PDF)"],
    ["https://apps.who.int/food-additives-contaminants-jecfa-database/Home/Chemical/386", "regulatory", "WHO JECFA evaluation"],
    // ProductForm.tsx's default for a manually added ingredient
    ["https://www.ewg.org/skindeep/ingredients/", "homepage", "EWG Skin Deep home page"],
  ];
  for (let i = 0; i < cases.length; i++) {
    const [url, kind, label] = cases[i];
    it(`${kind}: ${url}`, () => {
      const c = classifyCitation(url);
      expect(c.kind).toBe(kind);
      expect(c.label).toBe(label);
      expect(c.href).toBe(url);
    });
  }

  it("a search keeps the decoded term", () => {
    const c = classifyCitation("https://fdc.nal.usda.gov/food-search?query=Oleoresin%20Chilli");
    expect(c.publisher).toBe("USDA FoodData Central");
    expect(c.query).toBe("Oleoresin Chilli");
  });
});

describe("classifyCitation: other sites", () => {
  it("an EWG ingredient page is a database entry, not a search", () => {
    const c = classifyCitation("https://www.ewg.org/skindeep/ingredients/704567-NIACINAMIDE/");
    expect(c.kind).toBe("database");
    expect(c.label).toBe("EWG Skin Deep ingredient page");
  });

  it("PubMed: an article is scientific, ?term= is a search, the home page is neither", () => {
    expect(classifyCitation("https://pubmed.ncbi.nlm.nih.gov/12345678/").kind).toBe("scientific");
    const s = classifyCitation("https://pubmed.ncbi.nlm.nih.gov/?term=sodium+benzoate");
    expect(s.kind).toBe("search");
    expect(s.query).toBe("sodium benzoate");
    expect(classifyCitation("https://pubmed.ncbi.nlm.nih.gov/").kind).toBe("homepage");
  });

  it("web searches and unknown sites", () => {
    expect(classifyCitation("https://www.google.com/search?q=lilial").label).toBe('Web search: "lilial"');
    expect(classifyCitation("https://example.org/search?q=x").kind).toBe("search");
    const other = classifyCitation("https://www.cir-safety.org/ingredient/foo");
    expect(other.kind).toBe("other");
    expect(other.label).toBe("Page on cir-safety.org");
  });

  it("host matching ignores case; http stays http", () => {
    expect(classifyCitation("HTTPS://WWW.EWG.ORG/skindeep/search/?query=X").kind).toBe("search");
    expect(classifyCitation("http://www.fda.gov/food/x").href).toBe("http://www.fda.gov/food/x");
  });
});

describe("classifyCitation: unsafe or unusable values never become links", () => {
  const bad = ["", "   ", null, undefined, "not a url", "javascript:alert(1)", "data:text/html,x", "ftp://x.org/a"];
  for (let i = 0; i < bad.length; i++) {
    const value = bad[i];
    it(`invalid: ${String(value)}`, () => {
      const c = classifyCitation(value);
      expect(c.kind).toBe("invalid");
      expect(c.href).toBeNull();
    });
  }

  it("long search terms are shortened in the label but kept whole in the query", () => {
    const long = "a".repeat(100);
    const c = classifyCitation("https://fdc.nal.usda.gov/food-search?query=" + long);
    expect(c.query).toBe(long);
    expect(c.label.length).toBeLessThan(100);
    expect(c.label.endsWith('..."')).toBe(true);
  });
});

describe("isSearchCitation", () => {
  it("is true only for search-results pages", () => {
    expect(isSearchCitation("https://fdc.nal.usda.gov/food-search?query=Sugar")).toBe(true);
    expect(isSearchCitation("https://www.efsa.europa.eu/en/efsajournal/pub/4433")).toBe(false);
    expect(isSearchCitation(null)).toBe(false);
  });
});
