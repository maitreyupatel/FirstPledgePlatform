/**
 * Resume queue policy (ingest design D): product_queue rows written by the
 * cron, with attempts and progress in a JSON note (no schema change).
 */
import { describe, it, expect } from "vitest";
import {
  QUEUE_MAX_ATTEMPTS, QUEUE_LEASE_MS, encodeQueueNote, decodeQueueNote, offProductIdOf, sourceOfQueueRow,
  queueInsertOf, productFromQueueRow, isClaimable, orderClaimable, claimNote, nextQueueState, firstNote,
  remainingWork, queueStats, deadlineProgress, type QueueRow,
} from "../../server/services/ingestQueue";
import { AnalysisDeadlineError } from "../../server/services/aiVettingService";

const NOW = Date.UTC(2026, 11, 5, 9, 0, 0);
const product = {
  id: "8901234567890", barcode: "8901234567890", name: "Masala Noodles", brand: "Maggi",
  imageUrl: "https://images.openfoodfacts.org/x.jpg", ingredientsText: "Wheat flour, Salt, Sugar, Spices",
  categories: "", source: "food" as const,
};
function row(over: Partial<QueueRow> = {}): QueueRow {
  return {
    id: "q1", product_name: "Masala Noodles", brand: "Maggi", barcode: "8901234567890", image_url: null,
    ingredients_text: "Wheat flour, Salt, Sugar, Spices", source: "cron_auto", status: "pending",
    off_product_id: "food:8901234567890", error_message: null,
    requested_at: new Date(NOW - 86_400_000).toISOString(), processed_at: null, ...over,
  };
}

describe("queue note", () => {
  it("round-trips and truncates long messages", () => {
    const raw = encodeQueueNote({ v: 1, attempts: 2, reason: "error", at: "t", msg: "x".repeat(500), done: 3, total: 9 });
    const n = decodeQueueNote(raw);
    expect(n).toMatchObject({ attempts: 2, reason: "error", done: 3, total: 9 });
    expect(n.msg!.length).toBe(200);
  });
  it("treats empty or hand-written text as a fresh row", () => {
    expect(decodeQueueNote(null).attempts).toBe(0);
    expect(decodeQueueNote("reset by admin").attempts).toBe(0);
    expect(decodeQueueNote('{"attempts":-3}').attempts).toBe(0);
  });
});

describe("row <-> product", () => {
  it("off_product_id names the database and the barcode", () => {
    expect(offProductIdOf(product)).toBe("food:8901234567890");
    expect(sourceOfQueueRow({ off_product_id: "beauty:123" })).toBe("beauty");
    expect(sourceOfQueueRow({ off_product_id: "123" })).toBeNull();
  });
  it("an insert payload turns back into the same product", () => {
    const ins = queueInsertOf(product, firstNote({ kind: "not_started" }, NOW));
    expect(ins).toMatchObject({ status: "pending", source: "cron_auto", off_product_id: "food:8901234567890" });
    const back = productFromQueueRow(row({ ...ins, image_url: ins.image_url }));
    expect(back).toMatchObject({ barcode: product.barcode, name: product.name, brand: "Maggi", source: "food" });
  });
  it("a row without source prefix or ingredients is unusable", () => {
    expect(productFromQueueRow(row({ off_product_id: null }))).toBeNull();
    expect(productFromQueueRow(row({ ingredients_text: "  " }))).toBeNull();
  });
});

describe("claiming", () => {
  it("pending rows are claimable; failed and done rows are not", () => {
    expect(isClaimable(row(), NOW)).toBe(true);
    expect(isClaimable(row({ status: "failed" }), NOW)).toBe(false);
    expect(isClaimable(row({ status: "done" }), NOW)).toBe(false);
  });
  it("a processing row is claimable only after the lease (a killed run)", () => {
    const fresh = row({ status: "processing", processed_at: new Date(NOW - 60_000).toISOString() });
    const killed = row({ status: "processing", processed_at: new Date(NOW - QUEUE_LEASE_MS - 1).toISOString() });
    expect(isClaimable(fresh, NOW)).toBe(false);
    expect(isClaimable(killed, NOW)).toBe(true);
  });
  it("a row at the attempt cap is never claimed again", () => {
    const capped = row({ error_message: encodeQueueNote({ v: 1, attempts: QUEUE_MAX_ATTEMPTS, reason: "error", at: "" }) });
    expect(isClaimable(capped, NOW)).toBe(false);
  });
  it("rows from other sources are left alone", () => {
    expect(isClaimable(row({ source: "admin" }), NOW)).toBe(false);
  });
  it("least remaining work first, then oldest", () => {
    const big = row({ id: "big", ingredients_text: "Salt, Sugar, Wheat Flour, Palm Oil, Milk Solids, Cumin, Turmeric, Chilli" });
    const nearlyDone = row({
      id: "near", ingredients_text: "Salt, Sugar, Wheat Flour, Palm Oil, Milk Solids, Cumin, Turmeric, Chilli, Garlic, Onion",
      error_message: encodeQueueNote({ v: 1, attempts: 1, reason: "analysis_deadline", done: 9, total: 10, at: "" }),
    });
    const small = row({ id: "small", ingredients_text: "Salt, Sugar, Palm Oil", requested_at: new Date(NOW - 1000).toISOString() });
    const smallOlder = row({ id: "smallOlder", ingredients_text: "Rice, Salt, Cumin", requested_at: new Date(NOW - 5000).toISOString() });
    expect(orderClaimable([big, small, nearlyDone, smallOlder], NOW).map((r) => r.id)).toEqual(["near", "smallOlder", "small", "big"]);
  });
  it("remainingWork uses cached progress when known", () => {
    expect(remainingWork("Salt, Sugar, Wheat Flour, Palm Oil")).toBe(4);
    expect(remainingWork("Salt, Sugar, Wheat Flour, Palm Oil", { v: 1, attempts: 1, reason: "analysis_deadline", done: 3, total: 4, at: "" })).toBe(1);
  });
});

describe("state after an attempt", () => {
  const claimed = claimNote(decodeQueueNote(null), NOW); // attempts 1
  it("the claim itself is the attempt", () => {
    expect(claimed).toMatchObject({ attempts: 1, reason: "claimed" });
  });
  it("created and duplicate end the row as done", () => {
    expect(nextQueueState(claimed, { kind: "created" }, NOW).status).toBe("done");
    expect(nextQueueState(claimed, { kind: "duplicate" }, NOW).note.reason).toBe("duplicate");
  });
  it("a deadline keeps the row pending with its progress", () => {
    const s = nextQueueState(claimed, { kind: "deadline", write: false, done: 11, total: 32 }, NOW);
    expect(s).toMatchObject({ status: "pending", note: { attempts: 1, reason: "analysis_deadline", done: 11, total: 32 } });
  });
  it("a deadline without progress keeps the last known progress", () => {
    const prev = { v: 1 as const, attempts: 2, reason: "claimed" as const, done: 5, total: 9, at: "" };
    expect(nextQueueState(prev, { kind: "deadline", write: false }, NOW).note).toMatchObject({ done: 5, total: 9 });
  });
  it("not started releases the row without spending the attempt", () => {
    const s = nextQueueState(claimed, { kind: "not_started" }, NOW);
    expect(s).toMatchObject({ status: "pending", note: { attempts: 0, reason: "not_started" } });
  });
  it("the attempt cap fails the row and says why", () => {
    const last = { v: 1 as const, attempts: QUEUE_MAX_ATTEMPTS, reason: "claimed" as const, at: "" };
    const s = nextQueueState(last, { kind: "error", msg: "insert failed" }, NOW);
    expect(s.status).toBe("failed");
    expect(s.note.reason).toBe("attempts_exhausted");
    expect(s.note.msg).toMatch(/gave up after 4 attempts \(last: error\)/);
  });
  it("the give-up explanation survives the stored-note length cap", () => {
    const last = { v: 1 as const, attempts: QUEUE_MAX_ATTEMPTS, reason: "claimed" as const, at: "" };
    const s = nextQueueState(last, { kind: "error", msg: "e".repeat(400) }, NOW);
    const stored = decodeQueueNote(encodeQueueNote(s.note));
    expect(stored.msg).toMatch(/^gave up after 4 attempts \(last: error\)/);
  });
  it("first enqueue: tried products start at 1 attempt, untried at 0", () => {
    expect(firstNote({ kind: "deadline", write: true, done: 7, total: 7 }, NOW)).toMatchObject({ attempts: 1, reason: "write_deadline" });
    expect(firstNote({ kind: "not_started" }, NOW).attempts).toBe(0);
  });
});

describe("queueStats", () => {
  it("counts by status and finds the oldest pending row", () => {
    const s = queueStats([
      { status: "pending", requested_at: "2026-12-03T00:00:00Z" },
      { status: "pending", requested_at: "2026-12-01T00:00:00Z" },
      { status: "failed", requested_at: "2026-11-01T00:00:00Z" },
      { status: "processing", requested_at: "2026-12-04T00:00:00Z" },
    ]);
    expect(s).toEqual({ pending: 2, processing: 1, failed: 1, done: 0, oldestPendingAt: "2026-12-01T00:00:00Z" });
  });
});

describe("deadlineProgress", () => {
  it("reads the progress of the real AnalysisDeadlineError, which states it only in its message", () => {
    // The analysis pipeline's error has no done/total fields (the cron must
    // not depend on a change to that service): the message is the source.
    expect(deadlineProgress(new AnalysisDeadlineError(11, 32))).toEqual({ done: 11, total: 32 });
    expect(deadlineProgress(new AnalysisDeadlineError(0, 5))).toEqual({ done: 0, total: 5 });
  });
  it("prefers numeric fields when the error carries them", () => {
    const e = Object.assign(new Error("Write deadline passed"), { deadline: true, done: 7, total: 7 });
    expect(deadlineProgress(e)).toEqual({ done: 7, total: 7 });
  });
  it("gives no progress for anything else", () => {
    expect(deadlineProgress(new Error("insert failed"))).toEqual({});
    expect(deadlineProgress(null)).toEqual({});
    expect(deadlineProgress("after 1/2 ingredients")).toEqual({});
    expect(deadlineProgress({ done: "3", total: "4", message: 5 })).toEqual({});
  });
  it("feeds nextQueueState: a deadline keeps the progress it parsed", () => {
    const claimed = claimNote(decodeQueueNote(null), NOW);
    const p = deadlineProgress(new AnalysisDeadlineError(11, 32));
    const s = nextQueueState(claimed, { kind: "deadline", write: false, done: p.done, total: p.total }, NOW);
    expect(s).toMatchObject({ status: "pending", note: { attempts: 1, reason: "analysis_deadline", done: 11, total: 32 } });
  });
});
