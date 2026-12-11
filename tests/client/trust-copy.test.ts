/**
 * Trust copy regression guard (Dec 2026).
 *
 * The public UI claimed human sign-off, expert review, peer-reviewed research
 * and "every source cited". None of it was true: the cron publishes on
 * automatic checks (server/routes/cron.ts, publishGate.ts), and 74% of links
 * are search pages. Tests run in the node environment, so this scans the
 * source text instead of rendering components.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CLIENT_SRC = path.join(ROOT, "client", "src");

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  const names = readdirSync(dir);
  for (let i = 0; i < names.length; i++) {
    const full = path.join(dir, names[i]);
    if (statSync(full).isDirectory()) {
      if (full === path.join(CLIENT_SRC, "components", "ui")) continue; // shadcn primitives
      out.push(...sourceFiles(full));
    } else if (/\.(tsx?|html)$/.test(names[i])) {
      out.push(full);
    }
  }
  return out;
}

const PUBLIC_FILES = sourceFiles(CLIENT_SRC)
  .concat(path.join(ROOT, "client", "index.html"))
  // Admin-only screens may keep internal wording ("Banned" tab etc.).
  .filter((f) => !/[\\/](AdminDashboard|ProductForm)\.tsx$/.test(f));

const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

// Each phrase was on the public site in Dec 2026 and was false.
const FALSE_CLAIMS = [
  "human sign-off",
  "expert reviewers",
  "editorial team",
  "editorial review",
  "peer-reviewed",
  "independently verified",
  "science team",
  "view research citation",
  "trusted by experts",
  "backed by research",
  "regulation-grounded",
  "every source cited",
  "fully-cited",
  "ai-verified",
  "science-backed",
];

describe("public copy makes no false trust claims", () => {
  for (let i = 0; i < FALSE_CLAIMS.length; i++) {
    const phrase = FALSE_CLAIMS[i];
    it(`no "${phrase}"`, () => {
      const hits = PUBLIC_FILES.filter((f) => readFileSync(f, "utf8").toLowerCase().indexOf(phrase) >= 0);
      expect(hits.map((f) => path.relative(ROOT, f))).toEqual([]);
    });
  }

  it("no invented /10 safety scores on product cards", () => {
    const card = read("client/src/components/ProductCard.tsx");
    expect(card).not.toMatch(/SCORE_MAP/);
    expect(card).not.toMatch(/\/ 10/);
  });

  it("the public verdict label is Avoid, not Banned", () => {
    for (const rel of ["client/src/components/SafetyBadge.tsx", "client/src/components/SafetyMeter.tsx", "client/src/components/ProductCard.tsx"]) {
      expect(read(rel)).not.toMatch(/label:\s*"Banned"|:\s*"Banned"/);
    }
  });
});

describe("attribution and honest links are wired in", () => {
  it("every page renders the site footer with the ODbL notice", () => {
    expect(read("client/src/App.tsx")).toMatch(/<SiteFooter\s*\/>/);
    const footer = read("client/src/components/SiteFooter.tsx");
    expect(footer).toMatch(/which is made available here under the/);
    expect(footer).toMatch(/ODBL_URL/);
    expect(footer).toMatch(/DBCL_URL/);
    expect(footer).toMatch(/CC_BY_SA_30_URL/);
  });

  it("the product page credits its source and explains the ratings", () => {
    const detail = read("client/src/pages/ProductDetail.tsx");
    expect(detail).toMatch(/<ProductAttribution imageUrl=\{product\.imageUrl\}/);
    expect(read("client/src/components/ProductAttribution.tsx")).toMatch(/productSourceFromImageUrl/);
    expect(detail).toMatch(/<HowRatingsAreMade\s*\/>/);
  });

  it("ingredient links go through the citation classifier", () => {
    expect(read("client/src/components/IngredientAccordion.tsx")).toMatch(/classifyCitation/);
  });
});
