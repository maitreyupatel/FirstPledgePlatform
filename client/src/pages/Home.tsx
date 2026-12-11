import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Link } from "wouter";
import Header from "@/components/Header";
import Hero from "@/components/Hero";
import ProductCard from "@/components/ProductCard";
import { ArrowRight } from "lucide-react";
import { RATING_METHOD_STEPS } from "@/lib/ratingMethod";

const PRODUCT_PREVIEW_LIMIT = 8;

interface Product {
  id: string;
  name: string;
  brand: string;
  imageUrl: string;
  overallStatus: "safe" | "caution" | "banned";
  ingredientCount?: number;
}

// ── Stat count-up hook ──────────────────────────────────────────
function useCountUp(target: number, duration = 1200, decimals = 0) {
  const [count, setCount] = useState(0);
  const [started, setStarted] = useState(false);
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      ([entry]) => { if (entry.isIntersecting && !started) setStarted(true); },
      { threshold: 0.5 }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [started]);

  useEffect(() => {
    if (!started) return;
    const start = performance.now();
    const easeOutQuart = (t: number) => 1 - Math.pow(1 - t, 4);
    const frame = (now: number) => {
      const elapsed = now - start;
      const progress = Math.min(elapsed / duration, 1);
      setCount(parseFloat((target * easeOutQuart(progress)).toFixed(decimals)));
      if (progress < 1) requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }, [started, target, duration, decimals]);

  return { count, ref };
}

// ── Stat item with count-up ──────────────────────────────────────
function StatItem({ value, label, suffix = "" }: { value: number; label: string; suffix?: string }) {
  const { count, ref } = useCountUp(value, 1200, value % 1 !== 0 ? 1 : 0);
  return (
    <div
      ref={ref}
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        gap: "0.375rem",
        padding: "1.75rem 1.5rem",
      }}
    >
      <span
        className="font-display stat-gradient"
        style={{ fontSize: "var(--text-2xl)", fontWeight: 800, lineHeight: 1 }}
      >
        {count}{suffix}
      </span>
      <span
        style={{
          fontFamily: "var(--font-body)",
          fontSize: "var(--text-sm)",
          color: "var(--fp-text-secondary)",
          fontWeight: 500,
          letterSpacing: "0.01em",
        }}
      >
        {label}
      </span>
    </div>
  );
}

// ── Process connector SVG ────────────────────────────────────────
function ProcessConnector() {
  const ref = useRef<SVGPathElement | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          el.style.animation = "stroke-draw 1.2s var(--ease-out) forwards";
        }
      },
      { threshold: 0.5 }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  return (
    <svg
      className="hidden md:block absolute top-8 pointer-events-none"
      style={{ left: "calc(16.67% + 2rem)", right: "calc(16.67% + 2rem)", width: "calc(100% - 16.67% * 2 - 4rem)", height: "16px", overflow: "visible" }}
      viewBox="0 0 400 16"
      preserveAspectRatio="none"
      fill="none"
    >
      <path
        ref={ref}
        d="M0 8 Q100 8 200 8 Q300 8 400 8"
        stroke="var(--fp-teal-mid)"
        strokeWidth="1.5"
        strokeDasharray="6 4"
        strokeLinecap="round"
        strokeDashoffset="200"
        style={{ strokeDashoffset: 200 }}
        opacity="0.5"
      />
    </svg>
  );
}

export default function Home() {
  const { data: products, isLoading } = useQuery<Product[]>({
    queryKey: ["/api/products"],
  });

  return (
    <div style={{ minHeight: "100vh", color: "var(--fp-text-primary)" }}>
      <Header showAdminLink />
      <Hero />

      {/* ── Stats Strip ──────────────────────────────────────── */}
      <div
        id="stats"
        style={{
          position: "relative",
          zIndex: 20,
          background: "var(--fp-glass-base)",
          backdropFilter: "blur(12px)",
          WebkitBackdropFilter: "blur(12px)",
          borderTop: "1px solid var(--fp-glass-border)",
          borderBottom: "1px solid var(--fp-glass-border)",
        }}
      >
        <div
          style={{
            maxWidth: "800px",
            margin: "0 auto",
            display: "grid",
            gridTemplateColumns: "repeat(3, 1fr)",
          }}
        >
          {[
            {
              value: products?.reduce((sum, p) => sum + (p.ingredientCount ?? 0), 0) ?? 0,
              label: "Ingredients Analysed",
              suffix: "",
            },
            { value: products?.length ?? 0, label: "Products rated", suffix: "" },
            { value: 4, label: "Regulators cited", suffix: "" }, // EFSA, U.S. FDA, WHO (additive list) + FSSAI (generic declarations)
          ].map(({ value, label, suffix }, i) => (
            <div
              key={label}
              style={{
                borderRight: i < 2 ? "1px solid var(--fp-glass-border)" : "none",
              }}
            >
              <StatItem value={value} label={label} suffix={suffix} />
            </div>
          ))}
        </div>
      </div>

      {/* ── Products Section ─────────────────────────────────── */}
      <section id="products" style={{ padding: "6rem 1.5rem" }}>
        <div style={{ maxWidth: "1280px", margin: "0 auto" }}>

          {/* Section header */}
          <div className="reveal" style={{ marginBottom: "3rem", textAlign: "left" }}>
            <div className="glass-pill" style={{ marginBottom: "1rem" }}>
              <span style={{ width: 6, height: 6, borderRadius: "50%", background: "var(--fp-teal-bright)", display: "inline-block", flexShrink: 0 }} />
              Rated products
            </div>
            <h2
              className="font-display"
              style={{ fontSize: "var(--text-xl)", fontWeight: 700, marginBottom: "0.5rem", letterSpacing: "-0.025em" }}
            >
              Recently added
            </h2>
            <p style={{ fontFamily: "var(--font-body)", color: "var(--fp-text-secondary)", maxWidth: "48ch", lineHeight: 1.65 }}>
              Products below were rated mostly by AI and published after automatic checks or by an administrator. No expert reviews the ratings.
            </p>
          </div>

          {/* Product grid */}
          {isLoading ? (
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fill, minmax(min(300px, 100%), 1fr))",
                gap: "1.5rem",
              }}
            >
              {[1, 2, 3].map((i) => (
                <div
                  key={i}
                  className="glass-card"
                  style={{ overflow: "hidden", animationDelay: `${i * 100}ms` }}
                >
                  <div style={{ height: "240px", background: "var(--fp-glass-base)" }} />
                  <div style={{ padding: "1.25rem", display: "flex", flexDirection: "column", gap: "0.75rem" }}>
                    <div style={{ height: "10px", background: "var(--fp-glass-mid)", borderRadius: "9999px", width: "33%" }} />
                    <div style={{ height: "14px", background: "var(--fp-glass-mid)", borderRadius: "9999px", width: "75%" }} />
                    <div style={{ height: "4px", background: "var(--fp-glass-mid)", borderRadius: "9999px", width: "100%" }} />
                  </div>
                </div>
              ))}
            </div>
          ) : products && products.length > 0 ? (
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fill, minmax(min(300px, 100%), 1fr))",
                gap: "1.5rem",
              }}
            >
              {products.slice(0, PRODUCT_PREVIEW_LIMIT).map((product, i) => (
                <div
                  key={product.id}
                  style={{
                    opacity: 0,
                    animation: `fade-in 0.5s var(--ease-out) ${i * 70}ms forwards`,
                  }}
                >
                  <ProductCard
                    id={product.id}
                    name={product.name}
                    brand={product.brand}
                    imageUrl={product.imageUrl}
                    safetyStatus={product.overallStatus}
                  />
                </div>
              ))}
            </div>
          ) : (
            <div
              className="glass-card"
              style={{ padding: "6rem 2rem", textAlign: "center" }}
            >
              <p style={{ color: "var(--fp-text-muted)" }}>No products available yet. Check back soon!</p>
            </div>
          )}

          {/* See All Products CTA — only when truncation is actually happening */}
          {products && products.length > PRODUCT_PREVIEW_LIMIT && (
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                gap: "1rem",
                marginTop: "3rem",
                paddingTop: "2.5rem",
                borderTop: "1px solid var(--fp-glass-border)",
              }}
            >
              <p
                style={{
                  fontFamily: "var(--font-body)",
                  fontSize: "var(--text-sm)",
                  color: "var(--fp-text-muted)",
                  margin: 0,
                  letterSpacing: "-0.01em",
                }}
              >
                Showing {PRODUCT_PREVIEW_LIMIT} of{" "}
                <span style={{ color: "var(--fp-text-secondary)", fontWeight: 600 }}>
                  {products.length}
                </span>{" "}
                vetted products
              </p>
              <Link
                href="/products"
                className="btn-primary"
                style={{ gap: "0.625rem", cursor: "pointer", textDecoration: "none" }}
              >
                See All Products
                <ArrowRight size={16} />
              </Link>
            </div>
          )}
        </div>
      </section>

      {/* ── How It Works ─────────────────────────────────────── */}
      <section id="how-it-works" style={{ padding: "6rem 1.5rem", background: "var(--fp-glass-base)" }}>
        <div style={{ maxWidth: "1280px", margin: "0 auto" }}>

          <div className="reveal" style={{ textAlign: "center", marginBottom: "4rem" }}>
            <div className="glass-pill" style={{ marginBottom: "1rem" }}>Our Process</div>
            <h2
              className="font-display"
              style={{ fontSize: "var(--text-xl)", fontWeight: 700, letterSpacing: "-0.025em", marginBottom: "0.75rem" }}
            >
              How ratings are made
            </h2>
            <p style={{ fontFamily: "var(--font-body)", color: "var(--fp-text-secondary)", maxWidth: "48ch", margin: "0 auto", lineHeight: 1.65 }}>
              From a product label to a published rating, including what we do not do.
            </p>
          </div>

          <div style={{ position: "relative" }}>
            <ProcessConnector />
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(min(280px, 100%), 1fr))",
                gap: "1.5rem",
              }}
            >
              {RATING_METHOD_STEPS.map(({ step, title, body }) => (
                <div
                  key={step}
                  className="glass-card reveal"
                  style={{ padding: "2rem", display: "flex", flexDirection: "column", gap: "1.25rem" }}
                >
                  {/* Step badge + arrow */}
                  <div style={{ display: "flex", alignItems: "center", gap: "0.75rem" }}>
                    <div className="glass-pill" style={{ minWidth: "2.5rem", justifyContent: "center" }}>
                      <span className="font-display" style={{ fontWeight: 800, color: "var(--fp-teal-bright)", letterSpacing: 0 }}>
                        {step}
                      </span>
                    </div>
                    <ArrowRight
                      size={16}
                      style={{
                        color: "var(--fp-teal-mid)",
                        transition: "transform 200ms var(--ease-out)",
                      }}
                      className="process-arrow"
                    />
                  </div>

                  {/* Content */}
                  <div style={{ display: "flex", flexDirection: "column", gap: "0.5rem" }}>
                    <h3
                      className="font-display"
                      style={{ fontSize: "var(--text-lg)", fontWeight: 700, letterSpacing: "-0.02em" }}
                    >
                      {title}
                    </h3>
                    <p style={{ fontFamily: "var(--font-body)", fontSize: "var(--text-sm)", color: "var(--fp-text-secondary)", lineHeight: 1.7 }}>
                      {body}
                    </p>
                  </div>

                  {/* Divider */}
                  <div style={{ height: "1px", background: `linear-gradient(90deg, var(--fp-teal-mid), transparent)`, opacity: 0.4, marginTop: "auto" }} />
                </div>
              ))}
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
