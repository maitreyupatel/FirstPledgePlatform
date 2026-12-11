/**
 * Write guard for maintenance scripts (2026-12 security hardening, PR-E).
 * The developer .env points at the PRODUCTION project, so a script that
 * deletes, inserts or promotes must not reach a remote project by default.
 * Invariants:
 *  1. A local SUPABASE_URL needs no confirmation.
 *  2. A remote project is refused unless CONFIRM_SUPABASE_PROJECT_REF names
 *     it in the shell for this run; a confirmation stored in .env is refused.
 *  3. Every top-level server/scripts/*.ts that writes calls the guard before
 *     it can build a client. Checked statically: the scripts run on import,
 *     so they are never imported here.
 *  4. check:role has no hard-coded email default.
 * Uses the fake project ref abcdefghijklmnopqrst only.
 */

import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  CONFIRM_ENV,
  assertWriteTargetConfirmed,
  describeWriteTarget,
} from "../../server/scripts/lib/remoteGuard";

const FAKE_REF = "abcdefghijklmnopqrst";
const REMOTE_URL = `https://${FAKE_REF}.supabase.co`;

function guard(env: Record<string, string | undefined>, dotenvParsed?: Record<string, string>) {
  return assertWriteTargetConfirmed({ script: "test-script", env, dotenvParsed });
}

describe("remoteGuard: local targets pass without confirmation", () => {
  it.each(["http://127.0.0.1:54321", "http://localhost:54321", "http://[::1]:54321", "http://studio.localhost"])(
    "%s",
    (url) => {
      expect(guard({ SUPABASE_URL: url }).local).toBe(true);
    },
  );

  it("a host that only starts with localhost is remote", () => {
    expect(describeWriteTarget("https://localhost.attacker.example").local).toBe(false);
    expect(() => guard({ SUPABASE_URL: "https://localhost.attacker.example" })).toThrow(CONFIRM_ENV);
  });
});

describe("remoteGuard: remote targets need a shell confirmation", () => {
  it("refuses with no confirmation, naming the variable to set", () => {
    expect(() => guard({ SUPABASE_URL: REMOTE_URL })).toThrow(CONFIRM_ENV);
  });

  it("refuses a wrong confirmation", () => {
    expect(() => guard({ SUPABASE_URL: REMOTE_URL, [CONFIRM_ENV]: "zyxwvutsrqponmlkjihg" })).toThrow(
      /refuses to write/,
    );
  });

  it("accepts the right confirmation from the shell", () => {
    expect(guard({ SUPABASE_URL: REMOTE_URL, [CONFIRM_ENV]: FAKE_REF })).toMatchObject({
      ref: FAKE_REF,
      local: false,
    });
    expect(guard({ SUPABASE_URL: REMOTE_URL, [CONFIRM_ENV]: ` ${FAKE_REF} ` }).ref).toBe(FAKE_REF);
  });

  it("refuses a confirmation stored in .env, even the right one", () => {
    expect(() =>
      guard({ SUPABASE_URL: REMOTE_URL, [CONFIRM_ENV]: FAKE_REF }, { [CONFIRM_ENV]: FAKE_REF }),
    ).toThrow(/is set in \.env/);
    // Other .env keys do not block a shell confirmation
    expect(guard({ SUPABASE_URL: REMOTE_URL, [CONFIRM_ENV]: FAKE_REF }, { SUPABASE_URL: REMOTE_URL }).ref).toBe(
      FAKE_REF,
    );
  });

  it("a custom domain needs its hostname as the confirmation", () => {
    const url = "https://db.example.org";
    expect(() => guard({ SUPABASE_URL: url, [CONFIRM_ENV]: FAKE_REF })).toThrow(/db\.example\.org/);
    expect(guard({ SUPABASE_URL: url, [CONFIRM_ENV]: "db.example.org" })).toMatchObject({
      host: "db.example.org",
      ref: null,
      local: false,
    });
  });

  it("a supabase.co lookalike does not yield a project ref", () => {
    const url = `https://${FAKE_REF}.supabase.co.attacker.example`;
    expect(describeWriteTarget(url).ref).toBeNull();
    expect(() => guard({ SUPABASE_URL: url, [CONFIRM_ENV]: FAKE_REF })).toThrow(/refuses to write/);
  });

  it("throws on a missing or invalid SUPABASE_URL", () => {
    expect(() => guard({})).toThrow("SUPABASE_URL is not set");
    expect(() => guard({ SUPABASE_URL: "   " })).toThrow("SUPABASE_URL is not set");
    expect(() => guard({ SUPABASE_URL: "not a url" })).toThrow("SUPABASE_URL is not a valid URL");
  });
});

// ── Static checks over the scripts ───────────────────────────────────────────

const SCRIPTS_DIR = path.resolve(__dirname, "../../server/scripts");
const WRITE_MARKERS = [".insert(", ".update(", ".delete(", ".upsert(", "storage.create(", "auth.admin.createUser("];
const CLIENT_MARKERS = ["createClient(", "new SupabaseStorage("];

function topLevelScripts(): Array<{ file: string; src: string }> {
  return fs
    .readdirSync(SCRIPTS_DIR)
    .filter((f) => f.endsWith(".ts"))
    .map((file) => ({ file, src: fs.readFileSync(path.join(SCRIPTS_DIR, file), "utf8") }));
}

function writes(src: string): boolean {
  return WRITE_MARKERS.some((m) => src.indexOf(m) !== -1);
}

describe("maintenance scripts: the guard runs before any client exists", () => {
  it("the known write scripts are detected as writers (the check is not vacuous)", () => {
    const writers = topLevelScripts()
      .filter((s) => writes(s.src))
      .map((s) => s.file);
    expect(writers).toEqual(expect.arrayContaining(["checkUserRole.ts", "clearDatabase.ts", "createAdminUser.ts"]));
  });

  it("every script that writes calls assertWriteTargetConfirmed before createClient / new SupabaseStorage", () => {
    const offenders: string[] = [];
    for (const { file, src } of topLevelScripts()) {
      if (!writes(src)) continue;
      const guardAt = src.indexOf("assertWriteTargetConfirmed(");
      if (guardAt === -1) {
        offenders.push(`${file}: writes but never calls assertWriteTargetConfirmed`);
        continue;
      }
      for (const marker of CLIENT_MARKERS) {
        const at = src.indexOf(marker);
        if (at !== -1 && at < guardAt) offenders.push(`${file}: ${marker} comes before the guard`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("check:role has no hard-coded email default", () => {
    const src = fs.readFileSync(path.join(SCRIPTS_DIR, "checkUserRole.ts"), "utf8");
    expect(src).not.toMatch(/["'][^"'\s]+@[^"'\s]+\.[a-z]{2,}["']/i);
  });

  it("the superseded ingest scripts with the outdated publish rule are gone", () => {
    const files = topLevelScripts().map((s) => s.file);
    expect(files).not.toContain("bulkIngest.ts");
    expect(files).not.toContain("trialIngest.ts");
  });
});
