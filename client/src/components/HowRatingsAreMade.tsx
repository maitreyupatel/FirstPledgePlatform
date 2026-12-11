import { Link } from "wouter";
import { RATING_METHOD_NOTES, RATING_METHOD_STEPS } from "@/lib/ratingMethod";

/**
 * "How ratings are made" as a collapsible block for the product page. The
 * full version is the /how-ratings-are-made page; Home's #how-it-works
 * section renders the same RATING_METHOD_STEPS in its existing card grid.
 */
export default function HowRatingsAreMade() {
  return (
    <details className="glass rounded-2xl px-6 py-4" data-testid="how-ratings-are-made">
      <summary className="cursor-pointer font-semibold text-sm">How these ratings are made</summary>
      <ol className="mt-4 space-y-3 text-sm text-muted-foreground leading-relaxed list-decimal pl-5">
        {RATING_METHOD_STEPS.map((s) => (
          <li key={s.step}>
            <span className="font-semibold text-foreground">{s.title}.</span> {s.body}
          </li>
        ))}
      </ol>
      <ul className="mt-3 space-y-1 text-xs text-muted-foreground">
        {RATING_METHOD_NOTES.map((n) => (
          <li key={n}>{n}</li>
        ))}
      </ul>
      <Link href="/how-ratings-are-made" className="mt-3 inline-block text-xs text-primary hover:underline">
        Read more about how ratings are made
      </Link>
    </details>
  );
}
