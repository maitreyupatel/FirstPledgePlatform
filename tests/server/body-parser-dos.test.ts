/**
 * GHSA-27r3-jxmh-p828 regression (security hardening 2026-12, item 1).
 *
 * body-parser < 1.20.9 with default options (inflate on) let ONE anonymous
 * request crash the whole process: a gzip body followed by trailing garbage
 * raised an uncaught zlib error. The app's global express.json() ran before
 * routing and before auth, so every path, even an unmatched one, reached it.
 * Invariants:
 *  - the body-parser that express resolves is patched (>= 1.20.9)
 *  - there is no global body parser: the routes that read req.body parse it
 *    per route, AFTER requireAuth, with inflate:false
 *  - anonymous callers never reach a parser (unmatched path: 404, admin
 *    route: 401) and the server keeps serving afterwards
 *  - an admin's compressed body is a 415 JSON response and an oversized body
 *    a 413 JSON response, never a crash or a 500
 */

import { describe, it, expect, vi, beforeAll } from "vitest";
import express from "express";
import request from "supertest";
import { gzipSync } from "node:zlib";
import { createRequire } from "node:module";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { TEST_ADMIN_API_KEY } from "../fixtures/adminKey";

vi.mock("../../server/storage/supabaseStorage.js", () => ({
  SupabaseStorage: class {
    async list() {
      return [];
    }
    async getById() {
      return null;
    }
    async create(input: Record<string, unknown>) {
      return { id: "new", ...input };
    }
  },
}));
vi.mock("../../server/services/aiVettingService.js", () => ({ AIVettingService: class {} }));
vi.mock("../../server/services/citationService.js", () => ({ CitationService: class {} }));

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const serverDir = fileURLToPath(new URL("../../server/", import.meta.url));
const readRepoFile = (rel: string) => readFileSync(path.join(repoRoot, rel), "utf8");

/** The advisory's crash payload: gzip('{"a":1}') + 0x00 + 100 KiB of "X". */
const exploit = Buffer.concat([
  gzipSync(Buffer.from('{"a":1}')),
  Buffer.from([0x00]),
  Buffer.alloc(100 * 1024, 0x58),
]);

// superagent JSON-serializes a Buffer when the Content-Type is JSON
// ({"type":"Buffer","data":[...]}); the identity serializer sends raw bytes.
const rawBytes = (body: unknown) => body as string;

const admin = { Authorization: `Bearer ${TEST_ADMIN_API_KEY}` };

let app: any;

function sendExploit(method: "post" | "patch", url: string, headers: Record<string, string> = {}) {
  return request(app)
    [method](url)
    .set(headers)
    .set("Content-Type", "application/json")
    .set("Content-Encoding", "gzip")
    .serialize(rawBytes)
    .send(exploit);
}

beforeAll(async () => {
  process.env.NODE_ENV = "production";
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "service-key";
  // Both public-key names blank: no Supabase client is built, so no network
  process.env.SUPABASE_ANON_KEY = "";
  process.env.SUPABASE_PUBLISHABLE_KEY = "";
  process.env.ADMIN_API_KEY = TEST_ADMIN_API_KEY;
  vi.resetModules();
  ({ default: app } = await import("../../server/index.js"));
});

describe("harness", () => {
  it("delivers the exploit bytes to the server unmodified", async () => {
    const probe = express();
    probe.post("/probe", (req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        res.json({ length: body.length, magic: body.subarray(0, 2).toString("hex") });
      });
    });
    const res = await request(probe)
      .post("/probe")
      .set("Content-Type", "application/json")
      .set("Content-Encoding", "gzip")
      .serialize(rawBytes)
      .send(exploit);
    expect(res.body).toEqual({ length: exploit.length, magic: "1f8b" });
  });
});

describe("T1: the installed body-parser is patched", () => {
  const atLeast1209 = (version: string) => {
    const [major, minor, patch] = version.split(".").map((n) => parseInt(n, 10));
    return major > 1 || (major === 1 && (minor > 20 || (minor === 20 && patch >= 9)));
  };

  it("the copy express resolves is >= 1.20.9", () => {
    const expressPkg = createRequire(import.meta.url).resolve("express/package.json");
    const version: string = createRequire(expressPkg)("body-parser/package.json").version;
    expect(atLeast1209(version), `body-parser ${version}`).toBe(true);
  });

  it("every body-parser in package-lock.json is >= 1.20.9", () => {
    const lock = JSON.parse(readRepoFile("package-lock.json"));
    const copies = Object.keys(lock.packages).filter((k) => /(^|\/)node_modules\/body-parser$/.test(k));
    expect(copies.length).toBeGreaterThan(0);
    for (const k of copies) expect(atLeast1209(lock.packages[k].version), `${k} ${lock.packages[k].version}`).toBe(true);
  });
});

describe("T2: no global body parser; body routes parse after auth", () => {
  function tsFiles(dir: string): string[] {
    const out: string[] = [];
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) out.push(...tsFiles(full));
      else if (name.endsWith(".ts")) out.push(full);
    }
    return out;
  }

  it("server/index.ts mounts no app-wide body parser", () => {
    expect(readRepoFile("server/index.ts")).not.toMatch(/app\.use\(\s*(express\.json|express\.urlencoded|bodyParser)/);
  });

  it("each route that reads a body parses it after requireAuth (and after the vet limiter)", () => {
    const index = readRepoFile("server/index.ts");
    expect(index).toContain('app.post("/api/products", requireAuth, jsonProduct,');
    expect(index).toContain('app.patch("/api/products/:id", requireAuth, jsonProduct,');
    expect(index).toContain('app.post("/api/vet-ingredients", requireAuth, vetIngredientsLimiter, jsonText,');
    expect(readRepoFile("server/routes/adminReingest.ts")).toContain("requireAuth, jsonText,");
  });

  it("every server file that reads req.body imports the per-route parser; only jsonBody.ts builds one", () => {
    const files = tsFiles(serverDir);
    const parserModule = path.join(serverDir, "middleware", "jsonBody.ts");
    const readers = files.filter((f) => f !== parserModule && readFileSync(f, "utf8").includes("req.body"));
    expect(readers.length).toBeGreaterThanOrEqual(2);
    for (const f of readers) {
      expect(readFileSync(f, "utf8"), f).toMatch(/from\s+["'][^"']*middleware\/jsonBody["']/);
    }
    const parserBuilders = files.filter((f) =>
      /express\.(json|urlencoded|raw|text)\(|["']body-parser["']/.test(readFileSync(f, "utf8")),
    );
    expect(parserBuilders.map((f) => path.relative(serverDir, f).split(path.sep).join("/"))).toEqual([
      "middleware/jsonBody.ts",
    ]);
  });
});

describe("T3-T5: anonymous callers never reach a body parser", () => {
  it("T3: the exploit to an unmatched /api path is a JSON 404, and the server keeps serving", async () => {
    const res = await sendExploit("post", "/api/nope");
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Not found");
    // a non-API path (the SPA fallback only answers GET) is a 404 too
    expect((await sendExploit("post", "/some/page")).status).toBe(404);
    const health = await request(app).get("/api/health");
    expect(health.status).toBe(200);
    // Liveness only: this test's stub has no catalog or run log, so the verdict is "degraded"
    // (status "ok" now means a healthy catalog and cron); what matters is that it still answers.
    expect(["ok", "degraded"]).toContain(health.body.status);
  });

  it("T4: auth runs before parsing: an anonymous malformed body is a 401, not a parser error", async () => {
    const res = await request(app).post("/api/products").set("Content-Type", "application/json").send('{"a":');
    expect(res.status).toBe(401);
  });

  it("T5: the exploit to an admin route is a 401", async () => {
    expect((await sendExploit("post", "/api/vet-ingredients")).status).toBe(401);
    expect((await sendExploit("post", "/api/products")).status).toBe(401);
    expect((await sendExploit("patch", "/api/products/p1")).status).toBe(401);
    expect((await sendExploit("post", "/api/admin/products/p1/reingest")).status).toBe(401);
    expect((await request(app).get("/api/health")).status).toBe(200);
  });
});

describe("T6-T7: authenticated bodies are refused cleanly", () => {
  it("T6: an admin's gzip body is a 415 on every body route, and the server keeps serving", async () => {
    const res = await sendExploit("post", "/api/vet-ingredients", admin);
    expect(res.status).toBe(415);
    expect(res.body).toEqual({ error: "Unsupported Content-Encoding", code: "encoding.unsupported" });
    expect((await sendExploit("post", "/api/products", admin)).status).toBe(415);
    expect((await sendExploit("patch", "/api/products/p1", admin)).status).toBe(415);
    expect((await sendExploit("post", "/api/admin/products/p1/reingest", admin)).status).toBe(415);
    expect((await request(app).get("/api/health")).status).toBe(200);
  });

  it("T7: product bodies are capped at 256kb, vet bodies at 100kb (413 JSON); a 200 KB product body works", async () => {
    const big = await request(app)
      .post("/api/products")
      .set(admin)
      .send({ name: "P", brand: "B", summary: "x".repeat(300 * 1024) });
    expect(big.status).toBe(413);
    expect(big.body.code).toBe("entity.too.large");

    const bigVet = await request(app)
      .post("/api/vet-ingredients")
      .set(admin)
      .send({ ingredientsText: "x".repeat(150 * 1024) });
    expect(bigVet.status).toBe(413);

    // An unknown field is stripped by zod; the size alone is no reason to refuse
    const ok = await request(app)
      .post("/api/products")
      .set(admin)
      .send({ name: "P", brand: "B", pad: "x".repeat(200 * 1024) });
    expect(ok.status).toBe(201);
    expect(ok.body.pad).toBeUndefined();
  });
});

describe("T8: library-level isolation", () => {
  it("the installed express.json() with DEFAULT options survives the exploit in a separate process", () => {
    // Default options (inflate on) on purpose: this proves the library itself
    // is patched, independent of the app's per-route inflate:false.
    const script = `
      const express = require("express");
      const http = require("node:http");
      const zlib = require("node:zlib");
      const app = express();
      app.use(express.json());
      app.post("/echo", (req, res) => res.json({ ok: true }));
      app.get("/ping", (req, res) => res.json({ ok: true }));
      app.use((err, req, res, next) => res.status(err.status || 500).json({ code: err.type || null }));
      const server = app.listen(0, "127.0.0.1", () => {
        const port = server.address().port;
        const body = Buffer.concat([zlib.gzipSync(Buffer.from('{"a":1}')), Buffer.from([0]), Buffer.alloc(100 * 1024, 0x58)]);
        const post = http.request(
          { host: "127.0.0.1", port, method: "POST", path: "/echo",
            headers: { "Content-Type": "application/json", "Content-Encoding": "gzip", "Content-Length": body.length } },
          (res) => {
            res.resume();
            res.on("end", () => setTimeout(() => {
              http.get({ host: "127.0.0.1", port, path: "/ping" }, (res2) => {
                res2.resume();
                res2.on("end", () => { console.log("FOLLOWUP " + res2.statusCode); server.close(); process.exit(0); });
              });
            }, 200));
          });
        post.on("error", (e) => console.log("POSTERR " + e.code));
        post.end(body);
      });
    `;
    const result = spawnSync(process.execPath, ["-e", script], { cwd: repoRoot, timeout: 15_000, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("FOLLOWUP 200");
  });
});
