/**
 * No public sign-up UI (security hardening 2026-12, item 8).
 *
 * Admin accounts are created by an administrator (npm run create:admin);
 * the login page offers sign-in only. The real control is the Supabase
 * "Allow new users to sign up" setting, since the publishable key ships in
 * the bundle by design; this keeps the UI from inviting sign-ups.
 *
 * Static checks: tsconfig has jsx "preserve" and tests run in the node
 * environment, so no component is rendered here.
 */

import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const clientSrc = fileURLToPath(new URL("../../client/src/", import.meta.url));
const read = (rel: string) => readFileSync(path.join(clientSrc, rel), "utf8");

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (/\.(ts|tsx)$/.test(name)) out.push(full);
  }
  return out;
}

describe("no public sign-up", () => {
  it("nothing in client/src calls supabase.auth.signUp", () => {
    const files = sourceFiles(clientSrc);
    expect(files.length).toBeGreaterThan(10);
    for (const f of files) expect(readFileSync(f, "utf8"), f).not.toMatch(/auth\.signUp\(/);
  });

  it("the login form offers sign-in only", () => {
    const form = read("components/auth/LoginForm.tsx");
    expect(form).not.toMatch(/sign\s*-?\s*up/i);
    expect(form).not.toContain("Create Account");
    expect(form).toContain("Admin Login");
    expect(form).toContain("signIn(email, password)");
  });

  it("the auth context exposes no signUp", () => {
    expect(read("components/auth/AuthProvider.tsx")).not.toContain("signUp");
  });
});
