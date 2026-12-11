/**
 * Browser Supabase configuration (2026-12 security hardening, PR-F).
 * Invariants:
 *  1. client/src/lib/supabaseConfig.ts is the only client module that reads
 *     VITE_SUPABASE_* values, and the publishable key wins over the legacy
 *     anon key (static and at runtime).
 *  2. client/src never mentions a server key: no sb_secret_ prefix, no
 *     SERVICE_ROLE variable.
 *  3. The fetch layer no longer sends localStorage 'dev_api_key', where the
 *     removed setup-auth.js stored the service-role key.
 * Runs in the node environment; window and localStorage are stubbed.
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

// getAuthToken dynamic-imports ./supabase: no session, so it reaches the localStorage fallback
vi.mock("../../client/src/lib/supabase", () => ({
  supabase: {
    auth: {
      getSession: vi.fn().mockResolvedValue({ data: { session: null }, error: null }),
    },
  },
}));

const clientSrc = fileURLToPath(new URL("../../client/src/", import.meta.url));
const CONFIG_FILE = path.join(clientSrc, "lib", "supabaseConfig.ts");

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (/\.(ts|tsx)$/.test(name)) out.push(full);
  }
  return out;
}

describe("client Supabase configuration: static", () => {
  it("only lib/supabaseConfig.ts mentions VITE_SUPABASE_", () => {
    const files = sourceFiles(clientSrc);
    expect(files.length).toBeGreaterThan(10); // sanity: the walk found the tree
    const mentions = files
      .filter((f) => readFileSync(f, "utf8").indexOf("VITE_SUPABASE_") !== -1)
      .map((f) => path.relative(clientSrc, f).split(path.sep).join("/"));
    expect(mentions).toEqual(["lib/supabaseConfig.ts"]);
  });

  it("supabaseConfig.ts reads the publishable key before the legacy anon key", () => {
    const src = readFileSync(CONFIG_FILE, "utf8");
    const publishable = src.indexOf("VITE_SUPABASE_PUBLISHABLE_KEY");
    const anon = src.indexOf("VITE_SUPABASE_ANON_KEY");
    expect(publishable).toBeGreaterThan(-1);
    expect(anon).toBeGreaterThan(publishable);
  });

  it("client/src never mentions a server key", () => {
    const secretPrefix = "sb_" + "secret_";
    const offenders = sourceFiles(clientSrc)
      .filter((f) => {
        const src = readFileSync(f, "utf8");
        return src.indexOf(secretPrefix) !== -1 || src.indexOf("SERVICE_ROLE") !== -1;
      })
      .map((f) => path.relative(clientSrc, f));
    expect(offenders).toEqual([]);
  });
});

describe("client Supabase configuration: runtime", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("the publishable key wins; the legacy anon key is the fallback", async () => {
    vi.stubEnv("VITE_SUPABASE_URL", "https://abcdefghijklmnopqrst.supabase.co");
    vi.stubEnv("VITE_SUPABASE_PUBLISHABLE_KEY", "publishable-placeholder");
    vi.stubEnv("VITE_SUPABASE_ANON_KEY", "anon-placeholder");
    vi.resetModules();
    let cfg = await import("../../client/src/lib/supabaseConfig");
    expect(cfg.supabasePublicKey).toBe("publishable-placeholder");
    expect(cfg.isSupabaseConfigured).toBe(true);

    vi.stubEnv("VITE_SUPABASE_PUBLISHABLE_KEY", "");
    vi.resetModules();
    cfg = await import("../../client/src/lib/supabaseConfig");
    expect(cfg.supabasePublicKey).toBe("anon-placeholder");
    expect(cfg.isSupabaseConfigured).toBe(true);
  });

  it("is unconfigured without a URL or without any public key", async () => {
    vi.stubEnv("VITE_SUPABASE_URL", "https://abcdefghijklmnopqrst.supabase.co");
    vi.stubEnv("VITE_SUPABASE_PUBLISHABLE_KEY", "");
    vi.stubEnv("VITE_SUPABASE_ANON_KEY", "");
    vi.resetModules();
    let cfg = await import("../../client/src/lib/supabaseConfig");
    expect(cfg.isSupabaseConfigured).toBe(false);

    vi.stubEnv("VITE_SUPABASE_URL", "");
    vi.stubEnv("VITE_SUPABASE_PUBLISHABLE_KEY", "publishable-placeholder");
    vi.resetModules();
    cfg = await import("../../client/src/lib/supabaseConfig");
    expect(cfg.isSupabaseConfigured).toBe(false);
  });

  it("apiRequest never sends localStorage dev_api_key as a bearer", async () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => (k === "dev_api_key" ? "stale-service-role-placeholder" : null),
      setItem: () => {},
      removeItem: () => {},
    });
    const fetchMock = vi.fn().mockResolvedValue(new Response("[]", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const { apiRequest } = await import("../../client/src/lib/queryClient");
    await apiRequest("GET", "/api/products");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const headers = fetchMock.mock.calls[0][1].headers as Record<string, string>;
    expect(headers.Authorization).toBeUndefined();
  });
});
