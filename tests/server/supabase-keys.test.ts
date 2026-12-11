/**
 * Supabase API keys: new names with legacy fallback, build guard
 * (2026-12 security hardening, PR-F).
 * Invariants:
 *  1. SUPABASE_SECRET_KEY wins over SUPABASE_SERVICE_ROLE_KEY and
 *     SUPABASE_PUBLISHABLE_KEY over SUPABASE_ANON_KEY; a blank new name
 *     falls back to the legacy one.
 *  2. keyKind tells the key kinds apart, and describeSupabaseKeys reports
 *     kinds and source names only, never a value.
 *  3. The Vite build guard refuses a server-only key in any VITE_* variable
 *     and names the variable, never the value.
 *  4. The server builds its clients with the resolved keys, and no server,
 *     shared or api module reads the key variables directly.
 * Key-shaped fixtures are built at runtime, so the secret scan never sees a
 * literal key in this file.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  assertNoServerKeyInClientEnv,
  describeSupabaseKeys,
  containsSecretKey,
  keyKind,
  supabasePublicKey,
  supabaseServerKey,
} from "../../shared/supabaseKeys";

const createClientMock = vi.hoisted(() =>
  vi.fn((..._args: unknown[]) => ({ auth: { getUser: vi.fn() }, from: vi.fn() })),
);
vi.mock("@supabase/supabase-js", () => ({ createClient: createClientMock }));

const b64url = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
const fakeJwt = (payload: object) => [b64url({ alg: "HS256", typ: "JWT" }), b64url(payload), "s".repeat(16)].join(".");

const SECRET = "sb_" + "secret_" + "x".repeat(24);
const PUBLISHABLE = "sb_" + "publishable_" + "y".repeat(24);
const SERVICE_JWT = fakeJwt({ iss: "supabase", role: "service_role" });
const ANON_JWT = fakeJwt({ iss: "supabase", role: "anon" });
const USER_JWT = fakeJwt({ role: "authenticated" });
const FAKE_URL = "https://abcdefghijklmnopqrst.supabase.co";

describe("key precedence: new names first, legacy names as the fallback", () => {
  it("server key", () => {
    expect(supabaseServerKey({ SUPABASE_SECRET_KEY: SECRET, SUPABASE_SERVICE_ROLE_KEY: SERVICE_JWT })).toBe(SECRET);
    expect(supabaseServerKey({ SUPABASE_SERVICE_ROLE_KEY: SERVICE_JWT })).toBe(SERVICE_JWT);
    expect(supabaseServerKey({ SUPABASE_SECRET_KEY: "", SUPABASE_SERVICE_ROLE_KEY: SERVICE_JWT })).toBe(SERVICE_JWT);
    expect(supabaseServerKey({ SUPABASE_SECRET_KEY: "   ", SUPABASE_SERVICE_ROLE_KEY: SERVICE_JWT })).toBe(SERVICE_JWT);
    expect(supabaseServerKey({})).toBeUndefined();
    expect(supabaseServerKey({ SUPABASE_SECRET_KEY: "", SUPABASE_SERVICE_ROLE_KEY: "" })).toBeUndefined();
  });

  it("public key", () => {
    expect(supabasePublicKey({ SUPABASE_PUBLISHABLE_KEY: PUBLISHABLE, SUPABASE_ANON_KEY: ANON_JWT })).toBe(PUBLISHABLE);
    expect(supabasePublicKey({ SUPABASE_ANON_KEY: ANON_JWT })).toBe(ANON_JWT);
    expect(supabasePublicKey({ SUPABASE_PUBLISHABLE_KEY: " ", SUPABASE_ANON_KEY: ANON_JWT })).toBe(ANON_JWT);
    expect(supabasePublicKey({})).toBeUndefined();
  });

  it("values are trimmed", () => {
    expect(supabaseServerKey({ SUPABASE_SECRET_KEY: ` ${SECRET} ` })).toBe(SECRET);
  });

  it("the two families never mix: a server name is not a public key and vice versa", () => {
    expect(supabasePublicKey({ SUPABASE_SECRET_KEY: SECRET, SUPABASE_SERVICE_ROLE_KEY: SERVICE_JWT })).toBeUndefined();
    expect(supabaseServerKey({ SUPABASE_PUBLISHABLE_KEY: PUBLISHABLE, SUPABASE_ANON_KEY: ANON_JWT })).toBeUndefined();
  });
});

describe("keyKind", () => {
  it("tells the kinds apart", () => {
    expect(keyKind(SECRET)).toBe("secret");
    expect(keyKind(PUBLISHABLE)).toBe("publishable");
    expect(keyKind(SERVICE_JWT)).toBe("legacy-service-role");
    expect(keyKind(ANON_JWT)).toBe("legacy-anon");
    expect(keyKind(USER_JWT)).toBe("legacy-jwt");
    expect(keyKind("not-a-key")).toBe("unrecognized");
    expect(keyKind("a.b.c")).toBe("unrecognized");
    expect(keyKind([b64url({}), Buffer.from("not json").toString("base64url"), "s"].join("."))).toBe("unrecognized");
    expect(keyKind(undefined)).toBe("missing");
    expect(keyKind("")).toBe("missing");
  });

  it("ignores surrounding whitespace", () => {
    expect(keyKind(`  ${SECRET}\n`)).toBe("secret");
    expect(keyKind(` ${SERVICE_JWT} `)).toBe("legacy-service-role");
  });
});

describe("describeSupabaseKeys", () => {
  it("reports kinds and source names, never a value", () => {
    const env = {
      SUPABASE_SECRET_KEY: SECRET,
      SUPABASE_SERVICE_ROLE_KEY: SERVICE_JWT,
      SUPABASE_PUBLISHABLE_KEY: "",
      SUPABASE_ANON_KEY: ANON_JWT,
    };
    const line = describeSupabaseKeys(env);
    expect(line).toBe(
      "supabase keys: server=secret (from SUPABASE_SECRET_KEY), public=legacy-anon (from SUPABASE_ANON_KEY)",
    );
    for (const value of [SECRET, SERVICE_JWT, ANON_JWT]) expect(line.indexOf(value)).toBe(-1);
  });

  it("reports missing keys", () => {
    expect(describeSupabaseKeys({})).toBe(
      "supabase keys: server=missing (from unset), public=missing (from unset)",
    );
  });
});

describe("assertNoServerKeyInClientEnv (Vite build guard)", () => {
  it("refuses a secret key or a service_role JWT in a VITE_* variable, naming the variable only", () => {
    let message = "";
    try {
      assertNoServerKeyInClientEnv({ VITE_X: SECRET, VITE_Y: SERVICE_JWT, VITE_SUPABASE_URL: FAKE_URL });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("Refusing to build");
    expect(message).toContain("VITE_X");
    expect(message).toContain("VITE_Y");
    expect(message).not.toContain("VITE_SUPABASE_URL");
    expect(message.indexOf(SECRET)).toBe(-1);
    expect(message.indexOf(SERVICE_JWT)).toBe(-1);
  });

  it("refuses a padded or embedded secret key", () => {
    expect(() => assertNoServerKeyInClientEnv({ VITE_X: `  ${SECRET}` })).toThrow(/VITE_X/);
    expect(() => assertNoServerKeyInClientEnv({ VITE_CFG: JSON.stringify({ key: SECRET }) })).toThrow(/VITE_CFG/);
  });

  // Regression: Vercel hands Vite the commit message as VITE_VERCEL_GIT_COMMIT_MESSAGE.
  // PR #21's preview build failed because its message named "sb_secret_" in prose.
  it("does not mistake prose that names the key prefix for a key (Vercel's commit-message variable)", () => {
    const message =
      "supabase: new API key names\n\nSwitch to the new sb_publishable_/sb_secret_ keys; " +
      "the guard refuses a VITE_* value that contains an sb_secret_ key anywhere.";
    expect(containsSecretKey(message)).toBe(false);
    expect(keyKind(message)).toBe("unrecognized");
    expect(() =>
      assertNoServerKeyInClientEnv({
        VITE_VERCEL_GIT_COMMIT_MESSAGE: message,
        VITE_VERCEL_URL: "project-git-branch-team.vercel.app",
        VITE_VERCEL_ENV: "preview",
      }),
    ).not.toThrow();
    // ...while a real key hidden in the same kind of text is still refused
    expect(() => assertNoServerKeyInClientEnv({ VITE_VERCEL_GIT_COMMIT_MESSAGE: `${message} ${SECRET}` })).toThrow(
      /VITE_VERCEL_GIT_COMMIT_MESSAGE/,
    );
  });

  it("allows the publishable key, the legacy anon key and empty values", () => {
    expect(() =>
      assertNoServerKeyInClientEnv({
        VITE_SUPABASE_PUBLISHABLE_KEY: PUBLISHABLE,
        VITE_SUPABASE_ANON_KEY: ANON_JWT,
        VITE_SUPABASE_URL: FAKE_URL,
        VITE_EMPTY: "",
        VITE_UNSET: undefined,
      }),
    ).not.toThrow();
  });

  it("ignores non-VITE_ variables: server variables may hold server keys", () => {
    expect(() =>
      assertNoServerKeyInClientEnv({ SUPABASE_SECRET_KEY: SECRET, SUPABASE_SERVICE_ROLE_KEY: SERVICE_JWT }),
    ).not.toThrow();
  });
});

// ── Wiring: the server builds its clients with the resolved keys ────────────

const ENV_KEYS = [
  "SUPABASE_URL",
  "SUPABASE_ANON_KEY",
  "SUPABASE_PUBLISHABLE_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
  "SUPABASE_SECRET_KEY",
  "ADMIN_API_KEY",
  "NODE_ENV",
] as const;
let savedEnv: Record<string, string | undefined>;

describe("wiring", () => {
  beforeEach(() => {
    savedEnv = {};
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
    process.env.NODE_ENV = "production";
    process.env.SUPABASE_URL = FAKE_URL;
    process.env.SUPABASE_PUBLISHABLE_KEY = PUBLISHABLE;
    process.env.SUPABASE_ANON_KEY = ANON_JWT;
    process.env.SUPABASE_SECRET_KEY = SECRET;
    process.env.SUPABASE_SERVICE_ROLE_KEY = SERVICE_JWT;
    process.env.ADMIN_API_KEY = "";
    createClientMock.mockClear();
    vi.resetModules();
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  it("auth.ts verifies users through a client built with the publishable key", async () => {
    await import("../../server/middleware/auth.js");
    expect(createClientMock).toHaveBeenCalledTimes(1);
    expect(createClientMock.mock.calls[0][0]).toBe(FAKE_URL);
    expect(createClientMock.mock.calls[0][1]).toBe(PUBLISHABLE);
  });

  it("auth.ts falls back to the legacy anon key", async () => {
    process.env.SUPABASE_PUBLISHABLE_KEY = "";
    await import("../../server/middleware/auth.js");
    expect(createClientMock.mock.calls[0][1]).toBe(ANON_JWT);
  });

  it("the admin client and SupabaseStorage use the secret key", async () => {
    const { getSupabaseAdminClient } = await import("../../server/middleware/auth.js");
    createClientMock.mockClear();
    getSupabaseAdminClient();
    expect(createClientMock.mock.calls[0][1]).toBe(SECRET);

    const { SupabaseStorage } = await import("../../server/storage/supabaseStorage.js");
    createClientMock.mockClear();
    new SupabaseStorage();
    expect(createClientMock.mock.calls[0][1]).toBe(SECRET);
  });

  it("SupabaseStorage falls back to the legacy service_role key", async () => {
    process.env.SUPABASE_SECRET_KEY = "";
    const { SupabaseStorage } = await import("../../server/storage/supabaseStorage.js");
    new SupabaseStorage();
    expect(createClientMock.mock.calls[0][1]).toBe(SERVICE_JWT);
  });
});

// ── Static checks ────────────────────────────────────────────────────────────

const ROOT = path.resolve(__dirname, "../..");

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, out);
    else if (/\.(ts|tsx|js|mjs|cjs)$/.test(entry.name)) out.push(full);
  }
  return out;
}

describe("static: one place reads the key variables", () => {
  it("no server, shared or api module reads process.env.SUPABASE_*_KEY directly", () => {
    const direct = /process\.env(?:\.|\[\s*["'`])SUPABASE_(?:SERVICE_ROLE|ANON|SECRET|PUBLISHABLE)_KEY/;
    const allowed = path.join(ROOT, "shared", "supabaseKeys.ts");
    const files = ["server", "shared", "api"]
      .filter((d) => fs.existsSync(path.join(ROOT, d)))
      .flatMap((d) => sourceFiles(path.join(ROOT, d)))
      .filter((f) => f !== allowed);
    expect(files.length).toBeGreaterThan(10); // sanity: the walk found the tree

    const offenders: string[] = [];
    for (const file of files) {
      fs.readFileSync(file, "utf8")
        .split(/\r?\n/)
        .forEach((line, i) => {
          if (direct.test(line)) offenders.push(`${path.relative(ROOT, file)}:${i + 1}`);
        });
    }
    expect(offenders).toEqual([]);
  });

  it("the dead server/lib/supabase.ts and setup-auth.js are gone", () => {
    expect(fs.existsSync(path.join(ROOT, "server", "lib", "supabase.ts"))).toBe(false);
    expect(fs.existsSync(path.join(ROOT, "setup-auth.js"))).toBe(false);
  });

  it("vite.config.ts runs the build guard on the VITE_* env", () => {
    const src = fs.readFileSync(path.join(ROOT, "vite.config.ts"), "utf8");
    expect(src).toContain("assertNoServerKeyInClientEnv(loadEnv(");
  });
});
