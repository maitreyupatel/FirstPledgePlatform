import Header from "@/components/Header";
import { RATING_METHOD_NOTES, RATING_METHOD_STEPS } from "@/lib/ratingMethod";

/** Route /how-ratings-are-made (App.tsx). Backlog E3.7, minimal and honest. */
export default function Methodology() {
  return (
    <div className="min-h-screen">
      <Header showAdminLink />
      <main className="container max-w-3xl mx-auto px-4 md:px-6 py-8 pt-24 space-y-8">
        <header className="space-y-2">
          <h1 className="font-display font-extrabold text-3xl tracking-tight">How ratings are made</h1>
          <p className="text-sm text-muted-foreground leading-relaxed">
            What happens between a product label and the rating you see, including what we do not do.
          </p>
        </header>
        <ol className="space-y-6">
          {RATING_METHOD_STEPS.map((s) => (
            <li key={s.step} className="glass rounded-2xl p-6 space-y-2">
              <h2 className="font-display font-bold text-lg">
                <span className="text-primary mr-2">{s.step}</span>
                {s.title}
              </h2>
              <p className="text-sm text-muted-foreground leading-relaxed">{s.body}</p>
            </li>
          ))}
        </ol>
        <ul className="space-y-1 text-sm text-muted-foreground">
          {RATING_METHOD_NOTES.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      </main>
    </div>
  );
}
