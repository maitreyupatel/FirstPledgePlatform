import { Link } from "wouter";
import {
  CC_BY_SA_30_URL,
  DBCL_URL,
  ODBL_URL,
  OPEN_BEAUTY_FACTS,
  OPEN_FOOD_FACTS,
} from "@shared/productSource";

/**
 * Site-wide footer, rendered once after the router (App.tsx) so every page
 * carries the Open Food Facts / Open Beauty Facts licence notice. Replaces
 * Home.tsx's footer (dead "#" links, a newsletter box that discarded the
 * email, and a false verification claim).
 *
 * The first paragraph is the ODbL 1.0 section 4.3 example notice, with the
 * database names and the licence name as links, as 4.3 asks.
 */
const external = { target: "_blank", rel: "noopener noreferrer" } as const;
const linkClass = "underline underline-offset-2 hover:text-foreground";

export default function SiteFooter() {
  return (
    <footer
      data-testid="site-footer"
      className="border-t border-white/10 mt-16 px-6 py-8 text-xs leading-relaxed text-muted-foreground"
    >
      <div className="max-w-7xl mx-auto flex flex-col gap-3">
        <nav aria-label="Footer" className="flex flex-wrap gap-x-5 gap-y-2 text-sm">
          <Link href="/products" className={linkClass}>
            Products
          </Link>
          <Link href="/how-ratings-are-made" className={linkClass}>
            How ratings are made
          </Link>
        </nav>
        <p data-testid="odbl-notice">
          Contains information from{" "}
          <a href={OPEN_FOOD_FACTS.homeUrl} {...external} className={linkClass}>
            Open Food Facts
          </a>{" "}
          and{" "}
          <a href={OPEN_BEAUTY_FACTS.homeUrl} {...external} className={linkClass}>
            Open Beauty Facts
          </a>
          , which is made available here under the{" "}
          <a href={ODBL_URL} {...external} className={linkClass}>
            Open Database License (ODbL)
          </a>
          . Individual entries are available under the{" "}
          <a href={DBCL_URL} {...external} className={linkClass}>
            Database Contents License
          </a>
          ; product photos are by Open Food Facts and Open Beauty Facts contributors, under{" "}
          <a href={CC_BY_SA_30_URL} {...external} className={linkClass}>
            CC BY-SA 3.0
          </a>
          .
        </p>
        <p>
          Ingredient ratings and notes are produced automatically, mostly by an AI model. They are not part of
          Open Food Facts or Open Beauty Facts, and they are general information, not medical or dietary advice.
        </p>
        <p>© {new Date().getFullYear()} FirstPledge</p>
      </div>
    </footer>
  );
}
