/**
 * ADMIN_API_KEY minimum length (security hardening 2026-12, item 7).
 *
 * Any key length used to be accepted, and every bearer token, the admin key
 * included, was first sent to Supabase Auth. Invariants:
 *  - a key shorter than 32 chars (after trimming) is ignored: API-key admin
 *    access stays off, and the warning names the LENGTH, never the key
 *  - a weak key can never open the development "no auth configured" bypass
 *  - a 32+ char key works exactly as before
 *  - only JWT-shaped bearer tokens are sent to Supabase Auth, so the admin
 *    key never leaves the server
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { TEST_ADMIN_API_KEY, WEAK_ADMIN_API_KEY } from "../fixtures/adminKey";

const supa = vi.hoisted(() => ({ getUser: vi.fn() }));

vi.mock("@supabase/supabase-js", () => ({
  createClient: vi.fn(() => ({
    auth: { getUser: supa.getUser },
    from: () => ({
      select: () => ({ eq: () => ({ single: async () => ({ data: null, error: { message: "no profile" } }) }) }),
    }),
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

beforeEach(() => {
  savedEnv = {};
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  // Offline by default: blank (not deleted) values, so no Supabase client
  for (const k of ENV_KEYS) process.env[k] = "";
  process.env.NODE_ENV = "production";
  supa.getUser.mockReset();
  supa.getUser.mockResolvedValue({ data: { user: null }, error: { message: "invalid JWT", status: 401 } });
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

async function freshAuth() {
  vi.resetModules();
  return import("../../server/middleware/auth.js");
}

async function run(middleware: (req: any, res: any, next: () => void) => unknown, headers: Record<string, string>) {
  const out = { statusCode: 0, body: null as any };
  const res: any = {
    status(code: number) {
      out.statusCode = code;
      return res;
    },
    json(payload: any) {
      out.body = payload;
      return res;
    },
  };
  const req: any = { headers, method: "POST", path: "/api/products" };
  let nextCalled = false;
  await middleware(req, res, () => {
    nextCalled = true;
  });
  return { req, out, nextCalled };
}

/** Every console call, flattened to text (objects as JSON). */
function captureConsole() {
  const methods = ["log", "info", "warn", "error", "debug"] as const;
  const spies = methods.map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
  const text = (i: number) =>
    spies[i].mock.calls.map((args) =>
      args
        .map((a) => {
          if (typeof a === "string") return a;
          try {
            return JSON.stringify(a);
          } catch {
            return String(a);
          }
        })
        .join(" "),
    );
  return {
    warnings: () => text(methods.indexOf("warn")),
    all: () => methods.flatMap((_m, i) => text(i)),
    restore: () => spies.forEach((s) => s.mockRestore()),
  };
}

describe("usableAdminApiKey", () => {
  it("accepts 32+ chars after trimming, nothing shorter", async () => {
    const { usableAdminApiKey, MIN_ADMIN_API_KEY_LENGTH } = await freshAuth();
    expect(MIN_ADMIN_API_KEY_LENGTH).toBe(32);
    const k32 = "a".repeat(32);
    expect(usableAdminApiKey(WEAK_ADMIN_API_KEY)).toBeUndefined();
    expect(usableAdminApiKey(k32)).toBe(k32);
    expect(usableAdminApiKey("  " + k32 + "\n")).toBe(k32);
    expect(usableAdminApiKey(" " + "a".repeat(31) + " ")).toBeUndefined();
    expect(usableAdminApiKey(undefined)).toBeUndefined();
    expect(usableAdminApiKey("")).toBeUndefined();
  });
});

describe("requireAuth with a weak ADMIN_API_KEY", () => {
  it("refuses the weak key with 403; the warning names its length, never the key", async () => {
    process.env.ADMIN_API_KEY = WEAK_ADMIN_API_KEY;
    const logs = captureConsole();
    try {
      const { requireAuth } = await freshAuth();
      const r = await run(requireAuth, { authorization: `Bearer ${WEAK_ADMIN_API_KEY}` });
      expect(r.out.statusCode).toBe(403);
      expect(r.nextCalled).toBe(false);
      expect(r.req.user).toBeUndefined();
      expect(logs.warnings().filter((l) => l.includes("31 characters"))).toHaveLength(1);
      for (const line of logs.all()) expect(line).not.toContain(WEAK_ADMIN_API_KEY);
    } finally {
      logs.restore();
    }
  });

  it("a 32-char key with the matching bearer is admin", async () => {
    const k32 = "b".repeat(32);
    process.env.ADMIN_API_KEY = k32;
    const { requireAuth } = await freshAuth();
    const r = await run(requireAuth, { authorization: `Bearer ${k32}` });
    expect(r.nextCalled).toBe(true);
    expect(r.req.user).toEqual({ id: "admin", role: "admin" });
  });

  it("in development a weak key keeps the 'no auth configured' bypass CLOSED", async () => {
    process.env.NODE_ENV = "development";
    process.env.ADMIN_API_KEY = WEAK_ADMIN_API_KEY;
    const logs = captureConsole();
    try {
      const { requireAuth } = await freshAuth();
      const none = await run(requireAuth, {});
      expect(none.out.statusCode).toBe(401);
      expect(none.nextCalled).toBe(false);
      expect(none.req.user).toBeUndefined();
      const weak = await run(requireAuth, { authorization: `Bearer ${WEAK_ADMIN_API_KEY}` });
      expect(weak.out.statusCode).toBe(403);
      expect(weak.nextCalled).toBe(false);
      expect(weak.req.user).toBeUndefined();
    } finally {
      logs.restore();
    }
  });

  it("control: with no key configured at all, development still opens the bypass (unchanged)", async () => {
    process.env.NODE_ENV = "development";
    const logs = captureConsole();
    try {
      const { requireAuth } = await freshAuth();
      const r = await run(requireAuth, {});
      expect(r.nextCalled).toBe(true);
      expect(r.req.user).toEqual({ id: "dev", role: "admin" });
    } finally {
      logs.restore();
    }
  });
});

describe("optionalAuth with a weak ADMIN_API_KEY", () => {
  it("attaches no user for the matching bearer", async () => {
    process.env.ADMIN_API_KEY = WEAK_ADMIN_API_KEY;
    const logs = captureConsole();
    try {
      const { optionalAuth } = await freshAuth();
      const r = await run(optionalAuth, { authorization: `Bearer ${WEAK_ADMIN_API_KEY}` });
      expect(r.nextCalled).toBe(true);
      expect(r.req.user).toBeUndefined();
    } finally {
      logs.restore();
    }
  });
});

describe("only JWT-shaped tokens are sent to Supabase Auth", () => {
  const b64url = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");

  it("looksLikeJwt accepts three base64url segments only", async () => {
    const { looksLikeJwt } = await freshAuth();
    expect(looksLikeJwt([b64url({ alg: "HS256" }), b64url({ sub: "u1" }), "sig"].join("."))).toBe(true);
    expect(looksLikeJwt("a.b.")).toBe(true);
    expect(looksLikeJwt(TEST_ADMIN_API_KEY)).toBe(false);
    expect(looksLikeJwt("a.b")).toBe(false);
    expect(looksLikeJwt("a.b.c.d")).toBe(false);
    expect(looksLikeJwt("a b.c.d")).toBe(false);
    expect(looksLikeJwt(["a".repeat(8192), "b", "c"].join("."))).toBe(false);
  });

  it("the admin key is never sent to Supabase; a JWT-shaped token is", async () => {
    process.env.SUPABASE_URL = "https://example.supabase.co";
    process.env.SUPABASE_ANON_KEY = "public-key";
    process.env.ADMIN_API_KEY = TEST_ADMIN_API_KEY;
    const logs = captureConsole();
    try {
      const { requireAuth, optionalAuth } = await freshAuth();
      const viaKey = await run(requireAuth, { authorization: `Bearer ${TEST_ADMIN_API_KEY}` });
      expect(viaKey.nextCalled).toBe(true);
      expect(viaKey.req.user?.role).toBe("admin");
      const optional = await run(optionalAuth, { authorization: `Bearer ${TEST_ADMIN_API_KEY}` });
      expect(optional.req.user?.role).toBe("admin");
      expect(supa.getUser).not.toHaveBeenCalled();

      const jwt = [b64url({ alg: "HS256", typ: "JWT" }), b64url({ sub: "u1" }), "sig"].join(".");
      const viaJwt = await run(requireAuth, { authorization: `Bearer ${jwt}` });
      expect(supa.getUser).toHaveBeenCalledWith(jwt);
      expect(viaJwt.out.statusCode).toBe(403);
      expect(viaJwt.nextCalled).toBe(false);
    } finally {
      logs.restore();
    }
  });
});
