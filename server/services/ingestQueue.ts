/**
 * Resume queue for the daily ingest (table product_queue, migration 004):
 * the pure parts. A product the cron found but could not finish (analysis or
 * write deadline, a transient error, or never started because the budget ran
 * out) is parked here and processed FIRST by later runs, so the analyses it
 * already cached are reused instead of being lost when the product falls off
 * the search page.
 *
 * No schema change: migration 004's columns carry everything.
 * - off_product_id = "<food|beauty>:<barcode>" (OFF and OBF are separate
 *   databases, so the id names both; it also gives the product type).
 * - error_message  = a small JSON note (attempts, last reason, progress).
 * - status         = pending | processing (claimed) | done | failed.
 * - processed_at   = time of the last claim or result; a 'processing' row
 *   older than QUEUE_LEASE_MS was killed mid-run and may be claimed again.
 * - source         = 'cron_auto' for every row the cron writes.
 */
import type { OFFProduct } from "./openFoodFactsService";
import { parseIngredients } from "../utils/ingredientParser";

/** Claims per product, a killed run's claim included. 4 x ~8 fresh analyses per run covers the 32-ingredient worst case seen in production. */
export const QUEUE_MAX_ATTEMPTS = 4;
/** Same as ingestTelemetry's KILLED_AFTER_MS: past maxDuration (300 s) plus slack. */
export const QUEUE_LEASE_MS = 10 * 60 * 1000;
const MSG_MAX = 200;

export type QueueStatus = "pending" | "processing" | "done" | "failed";
export type QueueReason =
  | "not_started"        // the run's budget ran out before this product started
  | "analysis_deadline"  // AnalysisDeadlineError: partial progress is cached
  | "write_deadline"     // analysed (cached) but too late to start the create
  | "error"              // transient failure (DB write, provider outage)
  | "claimed"            // a run is processing it now
  | "created"            // done: the product row exists
  | "duplicate"          // done: an equivalent product already exists
  | "attempts_exhausted" // failed: QUEUE_MAX_ATTEMPTS claims without success
  | "unusable";          // failed: the row cannot be turned back into a product

export interface QueueRow {
  id: string;
  product_name: string;
  brand: string | null;
  barcode: string | null;
  image_url: string | null;
  ingredients_text: string | null;
  source: "cron_auto" | "user_request" | "admin";
  status: QueueStatus;
  off_product_id: string | null;
  error_message: string | null;
  requested_at: string;
  processed_at: string | null;
}

export interface QueueNote {
  v: 1;
  attempts: number;
  reason: QueueReason;
  /** Ingredients analysed when the last attempt stopped, and the product's total. */
  done?: number;
  total?: number;
  at: string;
  msg?: string;
}

export function encodeQueueNote(n: QueueNote): string {
  const copy: QueueNote = { v: 1, attempts: n.attempts, reason: n.reason, at: n.at };
  if (typeof n.done === "number") copy.done = n.done;
  if (typeof n.total === "number") copy.total = n.total;
  if (n.msg) copy.msg = n.msg.length > MSG_MAX ? n.msg.slice(0, MSG_MAX) : n.msg;
  return JSON.stringify(copy);
}

/** Tolerant: a hand-edited or empty error_message counts as a fresh row (0 attempts). */
export function decodeQueueNote(raw: string | null | undefined): QueueNote {
  const fresh: QueueNote = { v: 1, attempts: 0, reason: "not_started", at: "" };
  if (!raw) return fresh;
  try {
    const o = JSON.parse(raw);
    if (!o || typeof o !== "object") return fresh;
    const attempts = typeof o.attempts === "number" && o.attempts >= 0 ? Math.floor(o.attempts) : 0;
    const note: QueueNote = { v: 1, attempts: attempts, reason: typeof o.reason === "string" ? o.reason : "not_started", at: typeof o.at === "string" ? o.at : "" };
    if (typeof o.done === "number") note.done = o.done;
    if (typeof o.total === "number") note.total = o.total;
    if (typeof o.msg === "string") note.msg = o.msg;
    return note;
  } catch (_e) {
    return fresh;
  }
}

export function offProductIdOf(p: Pick<OFFProduct, "source" | "barcode">): string {
  return p.source + ":" + p.barcode;
}

export function sourceOfQueueRow(row: Pick<QueueRow, "off_product_id">): "food" | "beauty" | null {
  const id = row.off_product_id || "";
  if (id.indexOf("food:") === 0) return "food";
  if (id.indexOf("beauty:") === 0) return "beauty";
  return null;
}

/** Insert payload for a product the run could not finish. */
export function queueInsertOf(p: OFFProduct, note: QueueNote) {
  return {
    product_name: p.name,
    brand: p.brand || null,
    barcode: p.barcode || null,
    image_url: p.imageUrl || null,
    ingredients_text: p.ingredientsText || null,
    source: "cron_auto" as const,
    status: "pending" as const,
    off_product_id: offProductIdOf(p),
    error_message: encodeQueueNote(note),
  };
}

/** The OFF product a queued row stands for; null when the row is unusable. */
export function productFromQueueRow(row: QueueRow): OFFProduct | null {
  const source = sourceOfQueueRow(row);
  const text = (row.ingredients_text || "").trim();
  if (!source || !row.barcode || !text || !row.product_name) return null;
  return {
    id: row.barcode,
    barcode: row.barcode,
    name: row.product_name,
    brand: row.brand || "",
    imageUrl: row.image_url || "",
    ingredientsText: text,
    categories: "",
    source: source,
  };
}

/** May a run claim this row now? */
export function isClaimable(row: QueueRow, nowMs: number): boolean {
  if (row.source !== "cron_auto") return false;
  if (decodeQueueNote(row.error_message).attempts >= QUEUE_MAX_ATTEMPTS) return false;
  if (row.status === "pending") return true;
  if (row.status !== "processing") return false;
  const claimedAt = row.processed_at ? Date.parse(row.processed_at) : NaN;
  // A claim with no readable time is treated as expired: better one extra
  // attempt (capped) than a row stuck in 'processing' forever.
  return !(claimedAt > 0) || nowMs - claimedAt > QUEUE_LEASE_MS;
}

/**
 * Estimated fresh AI calls a product still needs. A queued row that stopped at
 * a deadline knows its progress (done/total; the done part is cached); any
 * other product counts all its parsed ingredients. Used to order queue rows
 * AND discovered candidates in one list: finish the cheapest work first.
 */
export function remainingWork(ingredientsText: string, note?: QueueNote): number {
  const total = Math.min(parseIngredients(ingredientsText).length, 50);
  if (note && typeof note.done === "number" && typeof note.total === "number" && note.total > 0) {
    return Math.max(0, Math.min(total, note.total - note.done));
  }
  return total;
}

/** Claim order: least remaining work first, then oldest request. */
export function orderClaimable(rows: QueueRow[], nowMs: number): QueueRow[] {
  const eligible = rows.filter((r) => isClaimable(r, nowMs));
  const work: { [id: string]: number } = {};
  eligible.forEach((r) => {
    work[r.id] = remainingWork(r.ingredients_text || "", decodeQueueNote(r.error_message));
  });
  return eligible.sort((a, b) => work[a.id] - work[b.id] || Date.parse(a.requested_at) - Date.parse(b.requested_at));
}

/** The note written when a run claims a row: the claim itself is the attempt, so a killed run still counts. */
export function claimNote(prev: QueueNote, nowMs: number): QueueNote {
  const n: QueueNote = { v: 1, attempts: prev.attempts + 1, reason: "claimed", at: new Date(nowMs).toISOString() };
  if (typeof prev.done === "number") n.done = prev.done;
  if (typeof prev.total === "number") n.total = prev.total;
  return n;
}

export type AttemptResult =
  | { kind: "created" }
  | { kind: "duplicate" }
  | { kind: "not_started" }
  | { kind: "deadline"; write: boolean; done?: number; total?: number }
  | { kind: "error"; msg: string }
  | { kind: "unusable" };

/**
 * Row state after an attempt. `claimed` is the note the claim wrote (attempts
 * already incremented). A row that was claimed but never started is released
 * with its previous attempt count: the run did not try it.
 */
export function nextQueueState(claimed: QueueNote, result: AttemptResult, nowMs: number): { status: QueueStatus; note: QueueNote } {
  const at = new Date(nowMs).toISOString();
  if (result.kind === "created" || result.kind === "duplicate") {
    return { status: "done", note: { v: 1, attempts: claimed.attempts, reason: result.kind, at: at } };
  }
  if (result.kind === "unusable") {
    return { status: "failed", note: { v: 1, attempts: claimed.attempts, reason: "unusable", at: at } };
  }
  if (result.kind === "not_started") {
    const released: QueueNote = { v: 1, attempts: Math.max(0, claimed.attempts - 1), reason: "not_started", at: at };
    if (typeof claimed.done === "number") released.done = claimed.done;
    if (typeof claimed.total === "number") released.total = claimed.total;
    return { status: "pending", note: released };
  }
  const note: QueueNote = { v: 1, attempts: claimed.attempts, reason: "error", at: at };
  if (result.kind === "deadline") {
    note.reason = result.write ? "write_deadline" : "analysis_deadline";
    const done = typeof result.done === "number" ? result.done : claimed.done;
    const total = typeof result.total === "number" ? result.total : claimed.total;
    if (typeof done === "number") note.done = done;
    if (typeof total === "number") note.total = total;
  } else {
    note.msg = result.msg;
    if (typeof claimed.done === "number") note.done = claimed.done;
    if (typeof claimed.total === "number") note.total = claimed.total;
  }
  if (claimed.attempts >= QUEUE_MAX_ATTEMPTS) {
    // The explanation goes FIRST: encodeQueueNote caps msg, and a long error text must not cut it off
    const why = "gave up after " + claimed.attempts + " attempts (last: " + note.reason + ")";
    note.msg = note.msg ? why + ": " + note.msg : why;
    note.reason = "attempts_exhausted";
    return { status: "failed", note: note };
  }
  return { status: "pending", note: note };
}

/** First enqueue of a discovered product that this run could not finish (no claim, so attempts start at 1 when it was tried). */
export function firstNote(result: AttemptResult, nowMs: number): QueueNote {
  const tried = result.kind === "deadline" || result.kind === "error";
  const base: QueueNote = { v: 1, attempts: tried ? 1 : 0, reason: "claimed", at: new Date(nowMs).toISOString() };
  return nextQueueState(base, result, nowMs).note;
}

/**
 * Progress a deadline error carries: numeric `done`/`total` fields when it has
 * them, else the "after N/M ingredients" its message states. (The analysis
 * pipeline's AnalysisDeadlineError builds its message from those two numbers
 * but does not expose them as fields.)
 */
export function deadlineProgress(err: unknown): { done?: number; total?: number } {
  const e = err as { done?: unknown; total?: unknown; message?: unknown } | null;
  if (!e) return {};
  if (typeof e.done === "number" && typeof e.total === "number") return { done: e.done, total: e.total };
  const m = typeof e.message === "string" ? /after (\d+)\/(\d+) ingredients/.exec(e.message) : null;
  return m ? { done: Number(m[1]), total: Number(m[2]) } : {};
}

/** Counts for telemetry; never names. */
export interface QueueStats {
  pending: number;
  processing: number;
  failed: number;
  done: number;
  oldestPendingAt: string | null;
}

export function queueStats(rows: Array<Pick<QueueRow, "status" | "requested_at">>): QueueStats {
  const s: QueueStats = { pending: 0, processing: 0, failed: 0, done: 0, oldestPendingAt: null };
  rows.forEach((r) => {
    s[r.status] = (s[r.status] || 0) + 1;
    if (r.status === "pending" && (!s.oldestPendingAt || Date.parse(r.requested_at) < Date.parse(s.oldestPendingAt))) {
      s.oldestPendingAt = r.requested_at;
    }
  });
  return s;
}
