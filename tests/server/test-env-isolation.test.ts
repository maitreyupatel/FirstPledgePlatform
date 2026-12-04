/**
 * Tests never load .env (2026-12 security hardening, PR-E).
 * The developer .env points at PRODUCTION, and dotenv fills every key that
 * is unset: a test that deletes SUPABASE_ANON_KEY to force the offline path
 * would get the production value back and send requests to production.
 * Invariants:
 *  1. server/index.ts and server/middleware/auth.ts skip dotenv under Vitest,
 *     and Vitest really sets VITEST in the workers.
 *  2. No module under server/ (outside server/scripts/, which tests never
 *     import), shared/ or api/ calls dotenv.config( without that guard on
 *     the same line.
 *  3. vitest.config.ts sets envDir: false, so Vite loads no .env* file into
 *     process.env or import.meta.env for tests.
 */

import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(__dirname, "../..");
const GUARD = "if (!process.env.VITEST) dotenv.config()";

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, out);
    else if (/\.(ts|tsx|js|mjs|cjs)$/.test(entry.name)) out.push(full);
  }
  return out;
}

describe("tests never load .env", () => {
  it("Vitest sets VITEST in the test workers, so the guard is live", () => {
    expect(process.env.VITEST).toBeTruthy();
  });

  it.each(["server/index.ts", "server/middleware/auth.ts"])("%s skips dotenv under Vitest", (rel) => {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    expect(src).toContain(GUARD);
  });

  it("no server, shared or api module calls dotenv.config( unguarded", () => {
    const scriptsDir = path.join(ROOT, "server", "scripts") + path.sep;
    const files = ["server", "shared", "api"]
      .filter((d) => fs.existsSync(path.join(ROOT, d)))
      .flatMap((d) => sourceFiles(path.join(ROOT, d)))
      .filter((f) => f.indexOf(scriptsDir) !== 0);
    expect(files.length).toBeGreaterThan(10); // sanity: the walk found the tree

    const offenders: string[] = [];
    for (const file of files) {
      fs.readFileSync(file, "utf8")
        .split(/\r?\n/)
        .forEach((line, i) => {
          if (line.indexOf("dotenv.config(") !== -1 && line.indexOf("if (!process.env.VITEST)") === -1) {
            offenders.push(`${path.relative(ROOT, file)}:${i + 1}`);
          }
        });
    }
    expect(offenders).toEqual([]);
  });

  it("vitest.config.ts disables .env loading with envDir: false", () => {
    const src = fs.readFileSync(path.join(ROOT, "vitest.config.ts"), "utf8");
    expect(src).toMatch(/^\s*envDir:\s*false,?\s*$/m);
  });
});
