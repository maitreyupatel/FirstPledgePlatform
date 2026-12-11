/**
 * What kind of page is an ingredient's "source" link?
 *
 * 74% of the links on published products (482 of 649, backup 2026-12-04)
 * are search-results pages (USDA FoodData Central food-search, EWG Skin Deep
 * search), not sources. The UI must label those as searches. Pure and
 * dependency-free so the server can use it too (e.g. to count search-only
 * citations in telemetry or tests).
 *
 * tsc target is below ES2015: no sticky (y) regex literals, no for-of over
 * Map/Set/matchAll iterators (use Array.from / index loops).
 */

export type CitationKind =
  | "search" // a search-results page: lets the reader look, supports nothing
  | "regulatory" // a regulator's document or database entry (EFSA, FDA, FSSAI, WHO JECFA, ...)
  | "scientific" // a specific paper or abstract (PubMed article, DOI)
  | "database" // a specific entry in a reference database (EWG ingredient page, PubChem compound)
  | "homepage" // a site's home or index page: not about this ingredient
  | "other" // any other http(s) page
  | "invalid"; // not a usable http(s) link: render no link at all

export interface CitationInfo {
  kind: CitationKind;
  /** Safe http(s) URL to put in href, or null. */
  href: string | null;
  /** Who publishes the page, e.g. "USDA FoodData Central"; host name when unknown. */
  publisher: string | null;
  /** The search term when kind === "search" (may be null if the URL carries none). */
  query: string | null;
  /** Short link text for the UI. */
  label: string;
}

interface SiteRule {
  /** Matched against the lower-cased host name. */
  host: RegExp;
  publisher: string;
  /** Kind for a specific (non-search, non-index) page on this site. */
  pageKind: "regulatory" | "scientific" | "database";
  /** Paths that are search-results pages on this site. */
  searchPath?: RegExp;
  /** Index/home pages on this site (not about any one ingredient). */
  indexPath?: RegExp;
  /** Link text for a specific page; default `${publisher} page`. */
  pageLabel?: (pathname: string) => string;
}

const SEARCH_KEYS = ["query", "q", "term", "search", "searchTerm", "s"];

// Order matters: first matching host wins (pubchem before the generic ncbi rule).
const SITES: SiteRule[] = [
  {
    host: new RegExp("(^|\\.)fdc\\.nal\\.usda\\.gov$"),
    publisher: "USDA FoodData Central",
    pageKind: "database",
    searchPath: new RegExp("^/(food-search|fdc-app\\.html)"),
    indexPath: new RegExp("^/?$"),
  },
  {
    host: new RegExp("(^|\\.)ewg\\.org$"),
    publisher: "EWG Skin Deep",
    pageKind: "database",
    searchPath: new RegExp("/search/?$"),
    indexPath: new RegExp("^/(skindeep/?(ingredients/?)?)?$"),
    pageLabel: () => "EWG Skin Deep ingredient page",
  },
  {
    host: new RegExp("(^|\\.)efsa\\.europa\\.eu$"),
    publisher: "EFSA",
    pageKind: "regulatory",
    pageLabel: (p) => (p.indexOf("/efsajournal/pub/") >= 0 ? "EFSA scientific opinion" : "EFSA page"),
  },
  {
    host: new RegExp("(^|\\.)fda\\.gov$"),
    publisher: "U.S. FDA",
    pageKind: "regulatory",
    pageLabel: (p) =>
      new RegExp("\\.pdf$", "i").test(p)
        ? "U.S. FDA document (PDF)"
        : p.indexOf("food-additive-status-list") >= 0
          ? "U.S. FDA Food Additive Status List"
          : "U.S. FDA page",
  },
  {
    host: new RegExp("(^|\\.)fssai\\.gov\\.in$"),
    publisher: "FSSAI",
    pageKind: "regulatory",
    pageLabel: (p) => (new RegExp("\\.pdf$", "i").test(p) ? "FSSAI document (PDF)" : "FSSAI page"),
  },
  {
    host: new RegExp("^apps\\.who\\.int$"),
    publisher: "WHO",
    pageKind: "regulatory",
    pageLabel: (p) => (p.indexOf("jecfa") >= 0 ? "WHO JECFA evaluation" : "WHO page"),
  },
  { host: new RegExp("(^|\\.)who\\.int$"), publisher: "WHO", pageKind: "regulatory" },
  {
    host: new RegExp("^pubchem\\.ncbi\\.nlm\\.nih\\.gov$"),
    publisher: "PubChem",
    pageKind: "database",
    indexPath: new RegExp("^/?$"),
  },
  {
    host: new RegExp("^pubmed\\.ncbi\\.nlm\\.nih\\.gov$"),
    publisher: "PubMed",
    pageKind: "scientific",
    searchPath: new RegExp("^/?$"), // pubmed.ncbi.nlm.nih.gov/?term=... is a search
    indexPath: new RegExp("^/?$"),
    pageLabel: () => "PubMed article",
  },
  { host: new RegExp("(^|\\.)ncbi\\.nlm\\.nih\\.gov$"), publisher: "NCBI", pageKind: "scientific" },
  { host: new RegExp("(^|\\.)doi\\.org$"), publisher: "DOI", pageKind: "scientific", pageLabel: () => "Research paper (DOI)" },
  { host: new RegExp("(^|\\.)echa\\.europa\\.eu$"), publisher: "ECHA", pageKind: "regulatory" },
  { host: new RegExp("(^|\\.)ec\\.europa\\.eu$"), publisher: "European Commission", pageKind: "regulatory" },
  {
    host: new RegExp("(^|\\.)(google|bing|duckduckgo)\\.[a-z.]+$"),
    publisher: "Web",
    pageKind: "database",
    searchPath: new RegExp("^/(search|html)?/?$"),
    indexPath: new RegExp("^/?$"),
  },
];

const MAX_QUERY_CHARS = 60;

function findSite(host: string): SiteRule | null {
  for (let i = 0; i < SITES.length; i++) if (SITES[i].host.test(host)) return SITES[i];
  return null;
}

/** First non-empty search term in the query string or (for hash-routed apps) the fragment. */
function searchTermOf(url: URL): string | null {
  const sources: URLSearchParams[] = [url.searchParams];
  const q = url.hash.indexOf("?");
  if (q >= 0) sources.push(new URLSearchParams(url.hash.slice(q + 1)));
  for (let s = 0; s < sources.length; s++) {
    for (let k = 0; k < SEARCH_KEYS.length; k++) {
      const v = sources[s].get(SEARCH_KEYS[k]);
      if (v && v.trim()) return v.trim();
    }
  }
  return null;
}

function shorten(text: string): string {
  return text.length > MAX_QUERY_CHARS ? text.slice(0, MAX_QUERY_CHARS - 3) + "..." : text;
}

export function classifyCitation(raw: string | null | undefined): CitationInfo {
  const text = String(raw == null ? "" : raw).trim();
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { kind: "invalid", href: null, publisher: null, query: null, label: "No link" };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return { kind: "invalid", href: null, publisher: null, query: null, label: "No link" };
  }
  const host = url.hostname.toLowerCase();
  const path = url.pathname;
  const site = findSite(host);
  const publisher = site ? site.publisher : host.replace(new RegExp("^www\\."), "");
  const term = searchTermOf(url);
  const href = url.href;

  const search: CitationInfo = {
    kind: "search",
    href,
    publisher,
    query: term,
    label: term ? publisher + ' search: "' + shorten(term) + '"' : publisher + " search",
  };
  const homepage: CitationInfo = { kind: "homepage", href, publisher, query: null, label: publisher + " home page" };
  const isIndex = site && site.indexPath ? site.indexPath.test(path) : false;

  if (site && site.searchPath && site.searchPath.test(path)) {
    // A search path with no term that is also the site's index is just the home page
    return term === null && isIndex ? homepage : search;
  }
  if (!site) {
    const lastSegment = (path.replace(new RegExp("/+$"), "").split("/").pop() || "").toLowerCase();
    if (lastSegment === "search" || term !== null) return search;
    if (path === "/" || path === "") return homepage;
    return { kind: "other", href, publisher, query: null, label: "Page on " + publisher };
  }
  if (isIndex) return homepage;
  return {
    kind: site.pageKind,
    href,
    publisher,
    query: null,
    label: site.pageLabel ? site.pageLabel(path) : publisher + " page",
  };
}

/** Convenience for server-side counting: true only for search-results pages. */
export function isSearchCitation(raw: string | null | undefined): boolean {
  return classifyCitation(raw).kind === "search";
}
