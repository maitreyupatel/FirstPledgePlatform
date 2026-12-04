/**
 * CI and runtime pinning (security hardening 2026-12, item 5).
 *
 * CI ran Node 20 (EOL 2026-04-30), never built what Vercel deploys and never
 * audited dependencies; package.json had no engines field. Invariants:
 *  - package.json pins engines.node to 24.x and CI uses the same major
 *  - the required check keeps its exact name, "check + test", and runs the
 *    type check, the tests, the production build and a BLOCKING critical
 *    audit of production dependencies
 *  - the build CI runs is the one Vercel runs (vercel.json buildCommand)
 *  - the "secret scan" job is still there
 * Static checks on the file text: no YAML dependency.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const read = (rel: string) => readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), "utf8");

const pkg = JSON.parse(read("package.json"));
const ci = read(".github/workflows/ci.yml").replace(/\r\n/g, "\n");
const vercel = JSON.parse(read("vercel.json"));

/** The steps of the job whose display name is given, split at each "- " step entry. */
function jobSteps(jobName: string): string[] {
  const start = ci.indexOf(`name: ${jobName}\n`);
  expect(start, `job "${jobName}"`).toBeGreaterThan(-1);
  // the job ends where the next top-level job key (two-space indent) starts
  const rest = ci.slice(start);
  const nextJob = rest.search(/\n {2}[A-Za-z0-9_-]+:\n/);
  const body = nextJob === -1 ? rest : rest.slice(0, nextJob);
  return body.split(/\n {6}- /).slice(1);
}

describe("Node version pinning", () => {
  it("package.json engines.node is 24.x", () => {
    expect(pkg.engines?.node).toBe("24.x");
  });

  it("CI's setup-node major equals the engines major", () => {
    const m = /node-version:\s*["']?(\d+)/.exec(ci);
    expect(m, "node-version in ci.yml").not.toBeNull();
    expect(m![1]).toBe(String(pkg.engines.node).split(".")[0]);
  });
});

describe('the required "check + test" job', () => {
  const steps = jobSteps("check + test");
  const runs = steps.map((s) => (/run:\s*(.+)/.exec(s) || [])[1] || "");

  it("keeps its exact name", () => {
    expect(ci).toMatch(/^ {4}name: check \+ test$/m);
  });

  it("type-checks, tests and builds what Vercel builds", () => {
    expect(runs).toContain("npm ci");
    expect(runs).toContain("npm run check");
    expect(runs).toContain("npm test");
    expect(runs).toContain("npm run build");
    expect(vercel.buildCommand).toBe("npm run build");
  });

  it("audits production dependencies, blocking at critical", () => {
    const critical = steps.filter((s) => s.includes("npm audit --omit=dev --audit-level=critical"));
    expect(critical).toHaveLength(1);
    expect(critical[0]).not.toContain("continue-on-error");
  });
});

describe('the "secret scan" job', () => {
  it("is still present and runs gitleaks", () => {
    const steps = jobSteps("secret scan");
    expect(steps.some((s) => s.includes("gitleaks/gitleaks-action"))).toBe(true);
  });
});
