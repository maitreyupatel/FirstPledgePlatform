/**
 * Supabase API key resolution (legacy JWT keys -> new sb_ keys, 2026-12).
 * New names win; the legacy names are the fallback until the legacy keys are
 * disabled in the dashboard. Never log a value or a length: kinds only.
 *
 * Used by the server, the scripts and vite.config.ts; never by the browser
 * bundle (client code reads its VITE_* values in client/src/lib/supabaseConfig.ts).
 */
type Env = Record<string, string | undefined>;

export type SupabaseKeyKind =
  | "secret"
  | "publishable"
  | "legacy-service-role"
  | "legacy-anon"
  | "legacy-jwt"
  | "unrecognized"
  | "missing";

export const SERVER_KEY_NAMES = ["SUPABASE_SECRET_KEY", "SUPABASE_SERVICE_ROLE_KEY"];
export const PUBLIC_KEY_NAMES = ["SUPABASE_PUBLISHABLE_KEY", "SUPABASE_ANON_KEY"];

function pick(env: Env, names: string[]): { name?: string; value?: string } {
  for (let i = 0; i < names.length; i++) {
    const v = env[names[i]];
    if (typeof v === "string" && v.trim() !== "") return { name: names[i], value: v.trim() };
  }
  return {};
}

export function supabaseServerKey(env: Env = process.env): string | undefined {
  return pick(env, SERVER_KEY_NAMES).value;
}

export function supabasePublicKey(env: Env = process.env): string | undefined {
  return pick(env, PUBLIC_KEY_NAMES).value;
}

function base64UrlDecode(s: string): string {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const pad = b64.length % 4 === 0 ? "" : "====".slice(b64.length % 4);
  return atob(b64 + pad);
}

/**
 * A secret key is the prefix plus a run of token characters, never just the
 * prefix. Vercel exposes the commit message (and other free text) to Vite as
 * VITE_VERCEL_* variables; a message that merely names "sb_secret_" is prose,
 * not a key, and must not break the build. Real keys are far longer than 16.
 */
const SECRET_KEY_START = new RegExp("^sb_secret_[A-Za-z0-9_-]{16,}");
const SECRET_KEY_ANYWHERE = new RegExp("sb_secret_[A-Za-z0-9_-]{16,}");

/** True when a secret key appears anywhere in the text (padded, quoted, inside JSON). */
export function containsSecretKey(text: string): boolean {
  return SECRET_KEY_ANYWHERE.test(text);
}

export function keyKind(raw: string | undefined): SupabaseKeyKind {
  // Trimmed, so a padded value cannot slip past the build guard as "unrecognized"
  const value = (raw ?? "").trim();
  if (!value) return "missing";
  if (SECRET_KEY_START.test(value)) return "secret";
  if (value.indexOf("sb_publishable_") === 0) return "publishable";
  const parts = value.split(".");
  if (parts.length === 3) {
    try {
      const role = JSON.parse(base64UrlDecode(parts[1])).role;
      if (role === "service_role") return "legacy-service-role";
      if (role === "anon") return "legacy-anon";
      return "legacy-jwt";
    } catch {
      return "unrecognized";
    }
  }
  return "unrecognized";
}

/** One startup line: kinds and source names only. */
export function describeSupabaseKeys(env: Env = process.env): string {
  const s = pick(env, SERVER_KEY_NAMES);
  const p = pick(env, PUBLIC_KEY_NAMES);
  return (
    `supabase keys: server=${keyKind(s.value)} (from ${s.name ?? "unset"}), ` +
    `public=${keyKind(p.value)} (from ${p.name ?? "unset"})`
  );
}

const SERVER_ONLY: SupabaseKeyKind[] = ["secret", "legacy-service-role"];

/**
 * Vite build guard: a VITE_* value is inlined into the public bundle.
 * Also refuses a secret key embedded anywhere inside a VITE_* value.
 */
export function assertNoServerKeyInClientEnv(env: Env): void {
  const bad = Object.keys(env).filter((k) => {
    if (k.indexOf("VITE_") !== 0) return false;
    const v = env[k] ?? "";
    return SERVER_ONLY.indexOf(keyKind(v)) !== -1 || containsSecretKey(v);
  });
  if (bad.length > 0) {
    throw new Error(
      `Refusing to build: ${bad.join(", ")} hold(s) a server-only Supabase key. ` +
        "Only the publishable (or legacy anon) key may reach the browser bundle.",
    );
  }
}
