/**
 * Where the admin role comes from (security hardening 2026-12, item 8).
 *
 * The role is read from user_profiles with the service-role client, never
 * from user-editable (user_metadata) or token (app_metadata) claims. A
 * self-registered account has no profile row, and must be refused.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const supa = vi.hoisted(() => ({ getUser: vi.fn(), single: vi.fn() }));

vi.mock("@supabase/supabase-js", () => ({
  createClient: vi.fn(() => ({
    auth: { getUser: supa.getUser },
    from: () => ({ select: () => ({ eq: () => ({ single: supa.single }) }) }),
  })),
}));

const ENV_KEYS = [
  "SUPABASE_URL",
  "SUPABASE_ANON_KEY",
  "SUPABASE_PUBLISHABLE_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
  "SUPABASE_SECRET_KEY",
  "ADMIN_API_KEY",
  "NODE_ENV",
];
let savedEnv: Record<string, string | undefined>;

// A JWT-shaped bearer, built at runtime (no token literal in the repo)
const b64url = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const token = [b64url({ alg: "none" }), b64url({ sub: "u1" }), "sig"].join(".");

/** Claims say admin everywhere a user could influence them. */
const metadataAdmin = {
  id: "u1",
  email: "user@example.com",
  user_metadata: { role: "admin" },
  app_metadata: { role: "admin" },
};

beforeEach(() => {
  savedEnv = {};
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  for (const k of ENV_KEYS) process.env[k] = "";
  process.env.NODE_ENV = "production";
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_ANON_KEY = "public-key";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "service-key";
  supa.getUser.mockReset();
  supa.single.mockReset();
  supa.getUser.mockResolvedValue({ data: { user: metadataAdmin }, error: null });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  vi.restoreAllMocks();
});

async function freshAuth() {
  vi.resetModules();
  return import("../../server/middleware/auth.js");
}

async function run(middleware: (req: any, res: any, next: () => void) => unknown) {
  const out = { statusCode: 0 };
  const res: any = {
    status(code: number) {
      out.statusCode = code;
      return res;
    },
    json() {
      return res;
    },
  };
  const req: any = { headers: { authorization: `Bearer ${token}` }, method: "POST", path: "/api/products" };
  let nextCalled = false;
  await middleware(req, res, () => {
    nextCalled = true;
  });
  return { req, out, nextCalled };
}

describe("requireAuth: the role is user_profiles.role only", () => {
  it("admin claims in user_metadata/app_metadata grant nothing when the profile says user", async () => {
    supa.single.mockResolvedValue({ data: { role: "user" }, error: null });
    const { requireAuth } = await freshAuth();
    const r = await run(requireAuth);
    expect(r.out.statusCode).toBe(403);
    expect(r.nextCalled).toBe(false);
  });

  it("no profile row (a fresh self-registration) is a 403", async () => {
    supa.single.mockResolvedValue({ data: null, error: { message: "JSON object requested, multiple (or no) rows returned" } });
    const { requireAuth } = await freshAuth();
    const r = await run(requireAuth);
    expect(r.out.statusCode).toBe(403);
    expect(r.nextCalled).toBe(false);
  });

  it("an admin profile is admin, and the profile is read with the service-role key", async () => {
    supa.single.mockResolvedValue({ data: { role: "admin" }, error: null });
    const { requireAuth } = await freshAuth();
    const r = await run(requireAuth);
    expect(r.nextCalled).toBe(true);
    expect(r.req.user.role).toBe("admin");
    expect(supa.getUser).toHaveBeenCalledWith(token);
    const { createClient } = await import("@supabase/supabase-js");
    expect((createClient as any).mock.calls.some((c: unknown[]) => c[1] === "service-key")).toBe(true);
  });
});

describe("optionalAuth: the same source", () => {
  it("a user with admin metadata and a 'user' profile is a user", async () => {
    supa.single.mockResolvedValue({ data: { role: "user" }, error: null });
    const { optionalAuth } = await freshAuth();
    const r = await run(optionalAuth);
    expect(r.nextCalled).toBe(true);
    expect(r.req.user.role).toBe("user");
  });
});
