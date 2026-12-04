/**
 * Final error handler (security hardening 2026-12, item 4).
 *
 * The old handler answered EVERY error with a 500 carrying err.message, so
 * client errors (malformed JSON, oversized or compressed bodies, an
 * undecodable path parameter) looked like server failures, and public 500
 * bodies leaked configuration detail. Invariants:
 *  - client errors keep their 4xx status, with a short JSON body
 *  - any other error is a 500 whose message and stack never leave a
 *    non-development server
 *  - public 500 bodies carry no configuration detail; no X-Powered-By header
 */

import { describe, it, expect, vi, beforeAll } from "vitest";
import express from "express";
import request from "supertest";
import { gzipSync } from "node:zlib";
import { apiErrorHandler, clientErrorStatus } from "../../server/middleware/errorHandler";
import { jsonBody } from "../../server/middleware/jsonBody";
import { TEST_ADMIN_API_KEY } from "../fixtures/adminKey";

const storageState = vi.hoisted(() => ({ listError: null as Error | null }));

vi.mock("../../server/storage/supabaseStorage.js", () => ({
  SupabaseStorage: class {
    async list() {
      if (storageState.listError) throw storageState.listError;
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

function miniApp() {
  const app = express();
  app.post("/api/echo", jsonBody("1kb"), (req, res) => {
    res.json(req.body);
  });
  app.get("/api/products/:id", (req, res) => {
    res.json({ id: req.params.id });
  });
  app.get("/api/boom", () => {
    throw new Error("secret internal detail");
  });
  app.use(apiErrorHandler);
  return app;
}

async function withNodeEnv<T>(value: string, fn: () => Promise<T>): Promise<T> {
  const saved = process.env.NODE_ENV;
  process.env.NODE_ENV = value;
  try {
    return await fn();
  } finally {
    process.env.NODE_ENV = saved;
  }
}

describe("apiErrorHandler: client errors keep their 4xx status", () => {
  const app = miniApp();

  it("malformed JSON is a 400", async () => {
    const res = await request(app).post("/api/echo").set("Content-Type", "application/json").send('{"a":');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "Malformed JSON body", code: "entity.parse.failed" });
  });

  it("a body over the limit is a 413", async () => {
    const res = await request(app).post("/api/echo").send({ a: "x".repeat(2048) });
    expect(res.status).toBe(413);
    expect(res.body).toEqual({ error: "Request body too large", code: "entity.too.large" });
  });

  it("a compressed body is a 415 (inflate:false)", async () => {
    const res = await request(app)
      .post("/api/echo")
      .set("Content-Type", "application/json")
      .set("Content-Encoding", "gzip")
      .serialize((b: unknown) => b as string)
      .send(gzipSync(Buffer.from('{"a":1}')));
    expect(res.status).toBe(415);
    expect(res.body.code).toBe("encoding.unsupported");
  });

  it("a non-UTF charset is a 415", async () => {
    const res = await request(app)
      .post("/api/echo")
      .set("Content-Type", "application/json; charset=latin1")
      .send('{"a":1}');
    expect(res.status).toBe(415);
    expect(res.body.code).toBe("charset.unsupported");
  });

  it("an undecodable path parameter is a 400", async () => {
    const res = await request(app).get("/api/products/%E0%A4%A");
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "Bad Request" });
  });
});

describe("apiErrorHandler: server errors", () => {
  const app = miniApp();

  it("outside development a 500 carries neither the message nor the stack", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await withNodeEnv("production", () => request(app).get("/api/boom"));
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: "Internal server error" });
      const text = JSON.stringify(res.body);
      expect(text).not.toContain("secret internal detail");
      expect(text).not.toContain("stack");
    } finally {
      spy.mockRestore();
    }
  });

  it("in development the message is included for debugging", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await withNodeEnv("development", () => request(app).get("/api/boom"));
      expect(res.status).toBe(500);
      expect(res.body.message).toBe("secret internal detail");
    } finally {
      spy.mockRestore();
    }
  });

  it("clientErrorStatus accepts only 4xx statuses", () => {
    expect(clientErrorStatus({ status: 404 })).toBe(404);
    expect(clientErrorStatus({ statusCode: 413 })).toBe(413);
    expect(clientErrorStatus({ status: 503 })).toBeUndefined();
    expect(clientErrorStatus(null)).toBeUndefined();
    expect(clientErrorStatus({ status: "400" })).toBe(400);
    expect(clientErrorStatus(new Error("plain"))).toBeUndefined();
  });
});

describe("real app", () => {
  let app: any;
  const admin = { Authorization: `Bearer ${TEST_ADMIN_API_KEY}` };

  beforeAll(async () => {
    process.env.NODE_ENV = "production";
    process.env.SUPABASE_URL = "https://example.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-key";
    process.env.SUPABASE_ANON_KEY = ""; // offline: no JWT verification attempt
    process.env.SUPABASE_PUBLISHABLE_KEY = "";
    process.env.ADMIN_API_KEY = TEST_ADMIN_API_KEY;
    vi.resetModules();
    ({ default: app } = await import("../../server/index.js"));
  });

  it("an admin's malformed product body is a 400, not a 500", async () => {
    const res = await request(app)
      .post("/api/products")
      .set(admin)
      .set("Content-Type", "application/json")
      .send('{"a":');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("entity.parse.failed");
  });

  it("an undecodable product id is a 400", async () => {
    const res = await request(app).get("/api/products/%E0%A4%A");
    expect(res.status).toBe(400);
  });

  it("responses carry no X-Powered-By header", async () => {
    const res = await request(app).get("/api/health");
    expect(res.status).toBe(200);
    expect(res.headers["x-powered-by"]).toBeUndefined();
  });

  it("a storage failure on the public list is a bare 500: no configuration detail", async () => {
    storageState.listError = new Error("Supabase down: SUPABASE_SERVICE_ROLE_KEY invalid");
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await request(app).get("/api/products");
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: "Failed to list products" });
      expect(JSON.stringify(res.body)).not.toMatch(/supabase|details|hasServiceRoleKey/i);
    } finally {
      storageState.listError = null;
      spy.mockRestore();
    }
  });
});
