/**
 * daily-ingest with the resume queue (ingest design D) and the run outcome
 * rules (design A). The OFF service is mocked per test through `discover`;
 * storage is an in-memory stub with the queue methods.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";
import { encodeQueueNote, decodeQueueNote, type QueueRow } from "../../server/services/ingestQueue";
import { AnalysisDeadlineError } from "../../server/services/aiVettingService";

let discover: (...args: any[]) => Promise<unknown[]> = async () => [];
vi.mock("../../server/services/openFoodFactsService", () => ({
  OpenFoodFactsService: class {
    async fetchDailyProducts(...args: any[]) {
      return discover(...args);
    }
  },
}));

import { buildCronRouter } from "../../server/routes/cron";

const food = (name: string, barcode: string, ingredientsText = "Salt, Sugar") =>
  ({ id: barcode, barcode, name, brand: name.split(" ")[0], imageUrl: "", ingredientsText, categories: "", source: "food" });

function queued(id: string, name: string, barcode: string, note?: object, over: Partial<QueueRow> = {}): QueueRow {
  return {
    id, product_name: name, brand: name.split(" ")[0], barcode, image_url: null, ingredients_text: "Salt, Sugar, Oil",
    source: "cron_auto", status: "pending", off_product_id: "food:" + barcode,
    error_message: note ? encodeQueueNote({ v: 1, at: "", reason: "analysis_deadline", attempts: 1, ...note } as any) : null,
    requested_at: "2026-12-01T09:00:00.000Z", processed_at: "2026-12-01T09:04:00.000Z", ...over,
  };
}

function harness(opts: { queue?: QueueRow[]; analyze?: (...a: any[]) => Promise<unknown>; count?: string; existing?: string[] } = {}) {
  process.env.CRON_SECRET = "test-secret";
  process.env.CRON_PRODUCTS_PER_DAY = opts.count ?? "2";
  const rows = (opts.queue ?? []).map((r) => ({ ...r }));
  const storage = {
    startIngestRun: vi.fn().mockResolvedValue(null),
    finishIngestRun: vi.fn().mockResolvedValue(undefined),
    hasBarcode: vi.fn(async (b: string) => (opts.existing ?? []).indexOf(b) >= 0),
    findByNameAndBrand: vi.fn().mockResolvedValue(null),
    hasSimilarProduct: vi.fn().mockResolvedValue(false),
    create: vi.fn(async (p: any) => ({ ...p, id: "new", overallStatus: "safe" })),
    recentIngestRuns: vi.fn().mockResolvedValue([]),
    queuedBarcodes: vi.fn(async () => rows.filter((r) => r.status !== "done").map((r) => r.barcode as string)),
    listClaimableQueue: vi.fn(async () => rows.filter((r) => r.status === "pending" || r.status === "processing")),
    claimQueued: vi.fn(async (row: QueueRow, note: string, at: string) => {
      const r = rows.find((x) => x.id === row.id && x.status === row.status);
      if (!r) return false;
      Object.assign(r, { status: "processing", error_message: note, processed_at: at });
      return true;
    }),
    finishQueued: vi.fn(async (id: string, status: string, note: string, at: string) => {
      Object.assign(rows.find((x) => x.id === id)!, { status, error_message: note, processed_at: at });
    }),
    enqueueProduct: vi.fn(async (row: any) => {
      rows.push({ ...row, id: "new-" + rows.length, requested_at: new Date().toISOString(), processed_at: null });
      return true;
    }),
  };
  const ok = async (names: unknown) => (names as string[]).map((name) => ({ name, status: "safe", rationale: "r", sourceUrl: "https://x", confidence: 0.9 }));
  const ai = { analyzeIngredients: vi.fn(opts.analyze ?? ok) };
  const app = express();
  app.use("/api/cron", buildCronRouter(ai as any, (() => storage) as any));
  const run = () => request(app).get("/api/cron/daily-ingest").set("Authorization", "Bearer test-secret").timeout(5000);
  return { storage, ai, run, rows };
}

const lastFinish = (storage: { finishIngestRun: { mock: { calls: any[][] } } }) =>
  storage.finishIngestRun.mock.calls[storage.finishIngestRun.mock.calls.length - 1];

beforeEach(() => {
  discover = async () => [];
});

describe("daily-ingest: resume queue", () => {
  it("processes queued products first and skips discovery when the queue covers the run", async () => {
    const spy = vi.fn(async () => [food("Fresh Chips", "8900000000009")]);
    discover = spy;
    const { storage, run, rows } = harness({
      queue: [queued("a", "Kissan Ketchup", "8901030000001", { done: 16, total: 22 }), queued("b", "Bingo Chips", "8901030000002")],
    });
    const res = await run();
    expect(res.status).toBe(200);
    expect(spy).not.toHaveBeenCalled(); // COUNT 2, two queued rows: no search at all
    expect(storage.create).toHaveBeenCalledTimes(2);
    expect(rows.map((r) => [r.id, r.status, decodeQueueNote(r.error_message).reason])).toEqual([
      ["a", "done", "created"],
      ["b", "done", "created"],
    ]);
    expect(res.body.queue).toEqual({ claimed: 2, enqueued: 0, released: 0, failed: 0 });
    const [, outcome, , detail] = lastFinish(storage);
    expect(outcome).toBe("ok");
    expect(detail.summary).toMatchObject({ searches: 0, searchFailed: false, queue: { claimed: 2 } });
  });

  it("searches only for what the queue did not cover, and never re-picks a queued barcode", async () => {
    const seen: boolean[] = [];
    discover = async (count: number, checkExists: (n: string, b: string, c: string) => Promise<boolean>) => {
      expect(count).toBe(1);
      seen.push(await checkExists("Failed Shampoo", "Peptide", "8900000000077")); // given up on earlier
      seen.push(await checkExists("New Namkeen", "Haldiram", "8900000000005"));
      return [food("New Namkeen", "8900000000005")];
    };
    const { storage, run } = harness({
      queue: [queued("a", "Kissan Ketchup", "8901030000001"), queued("f", "Failed Shampoo", "8900000000077", { attempts: 4 }, { status: "failed" })],
    });
    await run();
    expect(seen).toEqual([true, false]);
    expect(storage.hasBarcode).not.toHaveBeenCalledWith("8900000000077"); // answered from the queue, no DB call
    expect(storage.create).toHaveBeenCalledTimes(2);
  });

  it("a queued product that already exists is closed as duplicate without spending an attempt", async () => {
    const { storage, run, rows } = harness({ count: "1", queue: [queued("a", "Kissan Ketchup", "8901030000001")], existing: ["8901030000001"] });
    discover = async () => [food("Other Snack", "8900000000006")];
    await run();
    expect(rows[0].status).toBe("done");
    expect(decodeQueueNote(rows[0].error_message)).toMatchObject({ reason: "duplicate", attempts: 0 });
    expect(storage.claimQueued).not.toHaveBeenCalled();
    expect(storage.create).toHaveBeenCalledTimes(1); // the discovered product instead
  });

  it("a discovered product cut off by the deadline is parked with its progress; the unstarted one too", async () => {
    discover = async () => [food("Alpha Namkeen", "8900000000001", "Salt, Sugar"), food("Beta Namkeen", "8900000000002", "Salt, Sugar, Oil")];
    const deadline = Object.assign(new Error("Analysis deadline exceeded after 1/2 ingredients"), { deadline: true, done: 1, total: 2 });
    // The first item made a fresh AI call before the deadline: a real attempt
    const { storage, run, rows } = harness({ analyze: async (_n: unknown, _t: unknown, o: any) => { o.run.counts.fresh += 1; throw deadline; } });
    const res = await run();
    expect(res.status).toBe(200);
    expect(storage.create).not.toHaveBeenCalled();
    expect(rows.map((r) => [r.product_name, r.status, decodeQueueNote(r.error_message)])).toEqual([
      ["Alpha Namkeen", "pending", expect.objectContaining({ attempts: 1, reason: "analysis_deadline", done: 1, total: 2 })],
      ["Beta Namkeen", "pending", expect.objectContaining({ attempts: 0, reason: "not_started" })],
    ]);
    expect(rows[0].off_product_id).toBe("food:8900000000001");
    expect(res.body.queue).toMatchObject({ enqueued: 2 });
    expect(lastFinish(storage)[1]).toBe("error"); // nothing created, one failure (unchanged rule)
  });

  it("a queued product at its last attempt is marked failed, not retried forever", async () => {
    const deadline = Object.assign(new Error("Analysis deadline exceeded after 20/32 ingredients"), { deadline: true, done: 20, total: 32 });
    const { run, rows } = harness({ count: "1", queue: [queued("a", "Peptide Shampoo", "8900000000077", { attempts: 3, done: 16, total: 32 })], analyze: async (_n: unknown, _t: unknown, o: any) => { o.run.counts.fresh += 1; throw deadline; } });
    const res = await run();
    expect(rows[0].status).toBe("failed");
    expect(decodeQueueNote(rows[0].error_message)).toMatchObject({ attempts: 4, reason: "attempts_exhausted", done: 20, total: 32 });
    expect(res.body.queue).toMatchObject({ claimed: 1, failed: 1 });
  });

  it("an unreadable queue degrades to search-only and is recorded", async () => {
    discover = async () => [food("New Namkeen", "8900000000005")];
    const h = harness({ count: "1" });
    h.storage.queuedBarcodes.mockRejectedValue(new Error("relation product_queue unavailable"));
    await h.run();
    expect(h.storage.create).toHaveBeenCalledTimes(1);
    expect(lastFinish(h.storage)[3]).toMatchObject({ queueError: expect.stringMatching(/product_queue/) });
  });

  it("reads a queued product's progress from the real AnalysisDeadlineError (it states it in its message only)", async () => {
    const { run, rows } = harness({
      count: "1",
      queue: [queued("a", "Peptide Shampoo", "8900000000077", { attempts: 1, done: 4, total: 32 })],
      analyze: async (_n: unknown, _t: unknown, o: any) => {
        o.run.counts.fresh += 1;
        throw new AnalysisDeadlineError(11, 32);
      },
    });
    const res = await run();
    expect(res.status).toBe(200);
    expect(rows[0].status).toBe("pending");
    expect(decodeQueueNote(rows[0].error_message)).toMatchObject({ attempts: 2, reason: "analysis_deadline", done: 11, total: 32 });
  });

  it("a claimed product that got no fresh AI call before the deadline is refunded, not charged an attempt", async () => {
    const deadline = new AnalysisDeadlineError(0, 22);
    const { run, rows } = harness({
      count: "1",
      queue: [queued("a", "Peptide Shampoo", "8900000000077", { attempts: 2, done: 4, total: 22 })],
      analyze: async () => {
        throw deadline; // started inside the reserve: zero fresh calls
      },
    });
    const res = await run();
    expect(res.status).toBe(200);
    expect(rows[0].status).toBe("pending");
    expect(decodeQueueNote(rows[0].error_message)).toMatchObject({ attempts: 2, reason: "not_started" });
    expect(res.body.queue).toMatchObject({ claimed: 1, released: 1, failed: 0 });
  });

  it("the second item of a run that only got the window the first one left keeps its attempt", async () => {
    let call = 0;
    const { run, rows } = harness({
      queue: [queued("a", "Kissan Ketchup", "8901030000001"), queued("b", "Peptide Shampoo", "8900000000077", { attempts: 3, done: 10, total: 30 })],
      analyze: async (names: unknown, _t: unknown, o: any) => {
        call++;
        o.run.counts.fresh += 1;
        if (call === 1) return (names as string[]).map((name) => ({ name, status: "safe", rationale: "r", sourceUrl: "https://x", confidence: 0.9 }));
        throw new AnalysisDeadlineError(12, 30); // one fresh call in the leftover window, then out of time
      },
    });
    const res = await run();
    expect(res.status).toBe(200);
    expect(rows.map((r) => [r.id, r.status])).toEqual([["a", "done"], ["b", "pending"]]);
    // claimed at attempt 4 (the cap) and refunded to 3: it is not given up on
    expect(decodeQueueNote(rows[1].error_message)).toMatchObject({ attempts: 3, reason: "not_started" });
    expect(res.body.queue).toMatchObject({ claimed: 2, released: 1, failed: 0 });
  });

  it("a provider-wide rate limit refunds the attempt and leaves the rest of the run untouched", async () => {
    const limited = Object.assign(new Error("Groq rate limit persisted after 3 retries"), { code: "RATE_LIMITED" });
    const { storage, run, rows } = harness({
      queue: [queued("a", "Kissan Ketchup", "8901030000001", { attempts: 1 }), queued("b", "Bingo Chips", "8901030000002", { attempts: 2 })],
      analyze: async () => {
        throw limited;
      },
    });
    const res = await run();
    expect(res.status).toBe(200);
    expect(storage.create).not.toHaveBeenCalled();
    expect(rows.map((r) => [r.id, r.status, decodeQueueNote(r.error_message)])).toEqual([
      ["a", "pending", expect.objectContaining({ attempts: 1, reason: "not_started" })],
      ["b", "pending", expect.objectContaining({ attempts: 2, reason: "not_started" })],
    ]);
    expect(res.body.queue).toMatchObject({ claimed: 2, released: 2, failed: 0 });
  });

  it("a queued product skipped because its brand was just added is released, not charged an attempt", async () => {
    const { storage, run, rows } = harness({
      queue: [queued("a", "Kissan Ketchup", "8901030000001"), queued("b", "Kissan Jam", "8901030000002")],
    });
    const res = await run();
    expect(storage.create).toHaveBeenCalledTimes(1);
    expect(rows.map((r) => [r.id, r.status, decodeQueueNote(r.error_message)])).toEqual([
      ["a", "done", expect.objectContaining({ reason: "created" })],
      ["b", "pending", expect.objectContaining({ attempts: 0, reason: "not_started" })],
    ]);
    expect(res.body.queue).toMatchObject({ claimed: 2, released: 1 });
  });

  it("a row that another run claimed first is left alone", async () => {
    const h = harness({ count: "1", queue: [queued("a", "Kissan Ketchup", "8901030000001")] });
    h.storage.claimQueued.mockResolvedValue(false);
    discover = async () => [food("Other Snack", "8900000000006")];
    await h.run();
    expect(h.rows[0].status).toBe("pending");
    expect(h.storage.create).toHaveBeenCalledTimes(1);
    expect(h.storage.create.mock.calls[0][0].name).toBe("Other Snack");
  });

  it("queue storage that does not exist at all (an older deployment) does not stop the run", async () => {
    discover = async () => [food("New Namkeen", "8900000000005")];
    const h = harness({ count: "1" });
    const bare = { ...h.storage } as Record<string, unknown>;
    delete bare.queuedBarcodes;
    delete bare.listClaimableQueue;
    delete bare.claimQueued;
    delete bare.finishQueued;
    delete bare.enqueueProduct;
    const app = express();
    app.use("/api/cron", buildCronRouter(h.ai as any, (() => bare) as any));
    const res = await request(app).get("/api/cron/daily-ingest").set("Authorization", "Bearer test-secret").timeout(5000);
    expect(res.status).toBe(200);
    expect(h.storage.create).toHaveBeenCalledTimes(1);
  });
});

describe("daily-ingest: failed searches are never no_candidates", () => {
  it("throttled discovery with nothing found: error + 502, with the counts in detail", async () => {
    discover = async (_c: number, _e: unknown, onRecord: (r: unknown) => void) => {
      onRecord({ type: "auth", state: "anonymous" });
      onRecord({ type: "request", host: "off", kind: "search", label: "food:en:snacks:p1", attempt: 1, status: 503, ms: 400, outcome: "throttled", reason: "anon_search_wall" });
      onRecord({ type: "slot", label: "food:en:snacks:p1", via: "off", outcome: "throttled", reason: "anon_search_wall", eligible: 0, gated: {}, readsUsed: 0, readsFailed: 0 });
      return [];
    };
    const { storage, run } = harness({ count: "1" });
    const res = await run();
    expect(res.status).toBe(502);
    expect(storage.finishIngestRun).toHaveBeenCalledWith(null, "error", {}, expect.objectContaining({
      error: expect.stringMatching(/supply unknown, not exhausted/),
      summary: expect.objectContaining({ searches: 1, searchFailed: true, throttled: true, statuses: { "503": 1 } }),
    }));
  });

  it("answered-but-empty discovery stays no_candidates, with detail", async () => {
    discover = async (_c: number, _e: unknown, onRecord: (r: unknown) => void) => {
      onRecord({ type: "auth", state: "anonymous" });
      onRecord({ type: "request", host: "off", kind: "search", label: "food:en:snacks:p1", attempt: 1, status: 200, ms: 400, outcome: "empty", reason: "no_matches" });
      onRecord({ type: "slot", label: "food:en:snacks:p1", via: "off", outcome: "empty", reason: "no_matches", eligible: 0, gated: {}, readsUsed: 0, readsFailed: 0 });
      return [];
    };
    const { storage, run } = harness({ count: "1" });
    const res = await run();
    expect(res.status).toBe(200);
    expect(storage.finishIngestRun).toHaveBeenCalledWith(null, "no_candidates", {}, expect.objectContaining({ summary: expect.objectContaining({ searchFailed: false }) }));
  });

  it("discovery that throws does not stop a queued product from being finished", async () => {
    discover = async () => { throw new Error("OFF 503"); };
    const { storage, run } = harness({ queue: [queued("a", "Kissan Ketchup", "8901030000001")] });
    const res = await run();
    expect(res.status).toBe(200);
    expect(storage.create).toHaveBeenCalledTimes(1);
    const [, outcome, , detail] = lastFinish(storage);
    expect(outcome).toBe("ok");
    expect(detail.summary).toMatchObject({ searchFailed: true });
  });

  it("passes the discovery deadline and the exhausted-slot skip list to the service", async () => {
    const calls: any[] = [];
    discover = async (...args: any[]) => { calls.push(args[3]); return []; };
    const dry = { records: 2, auth: "anonymous", requests: 1, byOutcome: { empty: 1 }, statuses: { "200": 1 }, failedSlots: 0, fallbackUsed: false, calls: [],
      slots: [{ label: "food:en:fermented-foods:p1", via: "off", outcome: "ok", reason: "results", eligible: 0, gated: {}, readsUsed: 0, readsFailed: 0 }] };
    const h = harness({ count: "1" });
    h.storage.recentIngestRuns.mockResolvedValue([
      { job: "daily-ingest", started_at: new Date(Date.now() - 86_400_000).toISOString(), detail: { discovery: dry } },
      { job: "refresh-stale-ingredients", started_at: new Date(Date.now() - 2 * 86_400_000).toISOString(), detail: null },
      { job: "daily-ingest", started_at: new Date(Date.now() - 3 * 86_400_000).toISOString(), detail: { discovery: dry } },
    ]);
    const before = Date.now();
    await h.run();
    expect(calls[0].skipLabels).toEqual(["food:en:fermented-foods:p1"]);
    expect(calls[0].deadlineAt).toBeLessThanOrEqual(before + 60_000 + 1000);
  });
});
