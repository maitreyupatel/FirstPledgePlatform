/**
 * /api rate limiting keyed on the real client IP (security hardening
 * 2026-12, item 3). Before this, only /api/vet-ingredients was limited.
 * Invariants:
 *  - the key is req.ip (with trust proxy 1: the right-most X-Forwarded-For
 *    entry, the one Vercel wrote); a spoofed left-most entry changes nothing
 *  - x-vercel-forwarded-for is only a fallback when req.ip is unusable
 *  - different clients have separate buckets (IPv6: per /56)
 *  - a request with no usable key is NOT limited, rather than every such
 *    caller sharing one bucket (express-rate-limit's default would key them
 *    all on "undefined")
 *  - /api/health is never limited; /api/cron has its own, lower limit
 *  - the AI-spend routes share one budget per admin identity
 */

import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import express from "express";
import request from "supertest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  apiLimitPerMinute,
  clientIp,
  createIpLimiter,
  isGeneralLimitExempt,
  rateLimitKey,
} from "../../server/middleware/rateLimit";
import { TEST_ADMIN_API_KEY } from "../fixtures/adminKey";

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
vi.mock("../../server/services/aiVettingService.js", () => ({ AIVettingService: class {} }));
vi.mock("../../server/services/citationService.js", () => ({ CitationService: class {} }));

const fakeReq = (ip: string | undefined, headers: Record<string, string | string[]> = {}) =>
  ({ ip, headers }) as any;

describe("clientIp: source selection", () => {
  it("a valid req.ip wins over x-vercel-forwarded-for", () => {
    expect(clientIp(fakeReq("203.0.113.7", { "x-vercel-forwarded-for": "198.51.100.2" }))).toEqual({
      ip: "203.0.113.7",
      source: "req.ip",
    });
  });

  it("an IPv4-mapped IPv6 address is the IPv4 client", () => {
    expect(clientIp(fakeReq("::ffff:203.0.113.7")).ip).toBe("203.0.113.7");
  });

  it("without req.ip, the LAST x-vercel-forwarded-for entry is used, never the client-controlled first", () => {
    expect(clientIp(fakeReq(undefined, { "x-vercel-forwarded-for": "1.1.1.1, 198.51.100.2" }))).toEqual({
      ip: "198.51.100.2",
      source: "x-vercel-forwarded-for",
    });
  });

  it("garbage everywhere yields no key source", () => {
    expect(clientIp(fakeReq("not-an-ip", { "x-vercel-forwarded-for": "9".repeat(200) }))).toEqual({ source: "none" });
    expect(rateLimitKey(fakeReq("not-an-ip"))).toBeUndefined();
  });
});

describe("rateLimitKey: IPv6 clients are keyed per /56", () => {
  it("addresses in one /56 share a key; different /56s do not", () => {
    const a = rateLimitKey(fakeReq("2001:db8:abcd:1200::1"));
    const b = rateLimitKey(fakeReq("2001:db8:abcd:12ff::2"));
    const c = rateLimitKey(fakeReq("2001:db8:abcd:1300::1"));
    expect(a).toBeDefined();
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});

describe("isGeneralLimitExempt", () => {
  const exempt = (p: string) => isGeneralLimitExempt({ baseUrl: "", path: p } as any);

  it("exempts health and cron only", () => {
    for (const p of ["/api/health", "/api/health/", "/API/Health", "/api/cron", "/api/cron/daily-ingest"]) {
      expect(exempt(p), p).toBe(true);
    }
    for (const p of ["/api/healthz", "/api/cronx", "/api/products"]) {
      expect(exempt(p), p).toBe(false);
    }
  });

  it("works on the path as seen under a mount point", () => {
    expect(isGeneralLimitExempt({ baseUrl: "/api", path: "/health" } as any)).toBe(true);
    expect(isGeneralLimitExempt({ baseUrl: "/api", path: "/products" } as any)).toBe(false);
  });
});

describe("apiLimitPerMinute", () => {
  it("defaults to 300; 0 disables; junk falls back to the default", () => {
    expect(apiLimitPerMinute({})).toBe(300);
    expect(apiLimitPerMinute({ API_RATE_LIMIT_PER_MIN: "0" })).toBe(0);
    expect(apiLimitPerMinute({ API_RATE_LIMIT_PER_MIN: "abc" })).toBe(300);
    expect(apiLimitPerMinute({ API_RATE_LIMIT_PER_MIN: "-5" })).toBe(300);
    expect(apiLimitPerMinute({ API_RATE_LIMIT_PER_MIN: "120" })).toBe(120);
  });
});

describe("createIpLimiter on a mini app (trust proxy 1, as in production)", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  function miniApp(opts: { unsetIp?: boolean } = {}) {
    const app = express();
    app.set("trust proxy", 1);
    if (opts.unsetIp) {
      app.use((req, _res, next) => {
        Object.defineProperty(req, "ip", { value: undefined });
        next();
      });
    }
    app.use(createIpLimiter({ windowMs: 60_000, limit: 3, exempt: isGeneralLimitExempt }));
    app.get("/api/*", (_req, res) => {
      res.json({ ok: true });
    });
    return app;
  }

  const from = (app: express.Express, xff: string, path = "/api/products") =>
    request(app).get(path).set("X-Forwarded-For", xff);

  beforeAll(() => {
    warnSpy = vi.spyOn(console, "warn");
    errorSpy = vi.spyOn(console, "error");
  });

  afterEach(() => {
    // The library reports misuse (ERR_ERL_*) through console; none may appear
    const logged = [...warnSpy.mock.calls, ...errorSpy.mock.calls].map((args) => args.map(String).join(" "));
    expect(logged.filter((l) => l.includes("ERR_ERL"))).toEqual([]);
  });

  afterAll(() => {
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it("limits one client: 200, 200, 200, then a JSON 429 with standard headers", async () => {
    const app = miniApp();
    const statuses: number[] = [];
    let last: request.Response | undefined;
    for (let i = 0; i < 4; i++) {
      last = await from(app, "203.0.113.7");
      statuses.push(last.status);
    }
    expect(statuses).toEqual([200, 200, 200, 429]);
    expect(last!.body).toEqual({ error: "Too many requests. Please try again later." });
    expect(last!.headers["ratelimit"]).toBe("limit=3, remaining=0, reset=60");
    expect(last!.headers["ratelimit-policy"]).toBe("3;w=60");
    expect(last!.headers["retry-after"]).toBe("60");
  });

  it("two different client IPs are limited separately", async () => {
    const app = miniApp();
    for (let i = 0; i < 3; i++) expect((await from(app, "203.0.113.7")).status).toBe(200);
    expect((await from(app, "203.0.113.7")).status).toBe(429);
    expect((await from(app, "198.51.100.9")).status).toBe(200);
  });

  it("a spoofed left-most X-Forwarded-For entry does not reset the bucket", async () => {
    const app = miniApp();
    for (let i = 0; i < 3; i++) await from(app, "203.0.113.7");
    expect((await from(app, "9.9.9.9, 203.0.113.7")).status).toBe(429);
    expect((await from(app, "1.2.3.4, 5.6.7.8, 203.0.113.7")).status).toBe(429);
  });

  it("/api/health and /api/cron/* are never limited by the general limiter", async () => {
    const app = miniApp();
    for (let i = 0; i < 5; i++) {
      expect((await from(app, "203.0.113.7", "/api/health")).status).toBe(200);
      expect((await from(app, "203.0.113.7", "/api/cron/x")).status).toBe(200);
    }
  });

  it("fails open: requests with no usable key are never limited, not pooled into one bucket", async () => {
    const app = miniApp({ unsetIp: true });
    for (let i = 0; i < 5; i++) {
      const res = await request(app).get("/api/products");
      expect(res.status).toBe(200);
      expect(res.headers["ratelimit"]).toBeUndefined();
    }
  });

  it("without req.ip, the Vercel header still keys each client separately", async () => {
    const app = miniApp({ unsetIp: true });
    const vercel = (ip: string) => request(app).get("/api/products").set("x-vercel-forwarded-for", ip);
    for (let i = 0; i < 3; i++) expect((await vercel("198.51.100.2")).status).toBe(200);
    expect((await vercel("198.51.100.2")).status).toBe(429);
    expect((await vercel("198.51.100.3")).status).toBe(200);
  });

  it("the cron limiter is its own, lower budget", async () => {
    const app = express();
    app.set("trust proxy", 1);
    app.use("/api/cron", createIpLimiter({ windowMs: 3_600_000, limit: 2 }));
    app.get("/api/cron/daily-ingest", (_req, res) => {
      res.status(401).json({ error: "Unauthorized" });
    });
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) statuses.push((await from(app, "203.0.113.7", "/api/cron/daily-ingest")).status);
    // failed (401) attempts count too
    expect(statuses).toEqual([401, 401, 429]);
  });
});

describe("real app wiring", () => {
  let app: any;
  const admin = { Authorization: `Bearer ${TEST_ADMIN_API_KEY}` };

  beforeAll(async () => {
    process.env.NODE_ENV = "production";
    process.env.SUPABASE_URL = "https://example.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-key";
    process.env.SUPABASE_ANON_KEY = ""; // offline: no JWT verification attempt
    process.env.SUPABASE_PUBLISHABLE_KEY = "";
    process.env.ADMIN_API_KEY = TEST_ADMIN_API_KEY;
    delete process.env.API_RATE_LIMIT_PER_MIN;
    vi.resetModules();
    ({ default: app } = await import("../../server/index.js"));
  });

  it("/api routes carry the 300/min policy; /api/health carries no rate-limit header", async () => {
    const products = await request(app).get("/api/products");
    expect(products.status).toBe(200);
    expect(products.headers["ratelimit-policy"]).toBe("300;w=60");
    const health = await request(app).get("/api/health");
    expect(health.status).toBe(200);
    expect(health.headers["ratelimit"]).toBeUndefined();
    expect(health.headers["ratelimit-policy"]).toBeUndefined();
  });

  it("cron routes carry the cron policy (6 per hour)", async () => {
    const res = await request(app).get("/api/cron/daily-ingest");
    expect(res.headers["ratelimit-policy"]).toBe("6;w=3600");
  });

  it("the AI-spend routes share one 10/min budget per admin identity, whatever the network", async () => {
    const vet = (xff: string) =>
      request(app).post("/api/vet-ingredients").set(admin).set("X-Forwarded-For", xff).send({ ingredientsText: "aqua" });
    for (let i = 0; i < 10; i++) expect((await vet("203.0.113.7")).status).toBe(200);
    // same admin from another address: still the same, spent budget
    expect((await vet("198.51.100.9")).status).toBe(429);
    const refresh = await request(app).post("/api/admin/ingredient-analyses/aqua/refresh").set(admin);
    expect(refresh.status).toBe(429);
  });

  it("server/index.ts mounts the /api limiter before the first public route", () => {
    const src = readFileSync(fileURLToPath(new URL("../../server/index.ts", import.meta.url)), "utf8");
    const limiterAt = src.indexOf('app.use("/api", apiLimiter)');
    expect(limiterAt).toBeGreaterThan(-1);
    expect(limiterAt).toBeLessThan(src.indexOf('app.get("/api/products"'));
    expect(src.indexOf('app.use("/api/cron", cronLimiter)')).toBeGreaterThan(-1);
    expect(src.indexOf('app.use("/api/cron", cronLimiter)')).toBeLessThan(src.indexOf('app.use("/api/cron", buildCronRouter'));
  });
});
