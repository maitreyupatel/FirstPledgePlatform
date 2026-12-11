/**
 * Cron run telemetry (table ingest_runs, migration 010) — the pure parts,
 * kept out of the route handlers so they are unit-testable.
 */
import type { DiscoveryRecord, OffAuthState } from "./offHttp";

export type IngestJob = "daily-ingest" | "refresh-stale-ingredients";
/** Vercel's scheduler vs an operator's manual invocation (migration 011). */
export type IngestTrigger = "schedule" | "manual";

/** Vercel cron requests carry `user-agent: vercel-cron/1.0`. */
export function ingestTriggerOf(userAgent: unknown): IngestTrigger {
  return /vercel-cron/i.test(String(userAgent ?? "")) ? "schedule" : "manual";
}
export type IngestOutcome = "running" | "ok" | "partial" | "error" | "no_candidates";

export interface IngestRunCounts {
  productsCreated?: number;
  published?: number;
  drafts?: number;
  skipped?: number;
  refreshed?: number;
  failed?: number;
}

export interface IngestRunRecord {
  job: IngestJob;
  startedAt: string;
  finishedAt: string | null;
  outcome: IngestOutcome;
}

/**
 * Outcome of a finished run. A draft is a SUCCESSFUL ingest (the publish
 * gates held a doubtful product for review), so drafts never count against
 * the run; only failures do — e.g. a product abandoned at the deadline.
 */
export function ingestOutcome(counts: IngestRunCounts): Exclude<IngestOutcome, "running" | "no_candidates"> {
  const succeeded = (counts.productsCreated ?? 0) + (counts.refreshed ?? 0);
  const failed = counts.failed ?? 0;
  if (failed > 0 && succeeded === 0) return "error";
  if (failed > 0) return "partial";
  return "ok";
}

// Past maxDuration (300s) plus slack: a run still 'running' after this was killed.
const KILLED_AFTER_MS = 10 * 60 * 1000;
// Lenient flag for generic monitors probing at any hour; the daily
// health-watch applies its own, stricter timed check on hoursSinceLastRun.
const RUN_STALE_AFTER_HOURS = 26;

export interface IngestHealth {
  lastRunAt: string;
  lastOutcome: IngestOutcome | "killed";
  hoursSinceLastRun: number;
  stale: boolean;
}

/** Public health summary of the latest run — outcome and timing only, never run detail. */
export function summarizeIngestRun(run: IngestRunRecord, nowMs: number): IngestHealth {
  const startedMs = Date.parse(run.startedAt);
  const hours = (nowMs - startedMs) / 3_600_000;
  const killed = run.outcome === "running" && nowMs - startedMs > KILLED_AFTER_MS;
  return {
    lastRunAt: run.startedAt,
    lastOutcome: killed ? "killed" : run.outcome,
    hoursSinceLastRun: Math.round(hours * 10) / 10,
    stale: hours > RUN_STALE_AFTER_HOURS,
  };
}

// -- Discovery telemetry (ingest_runs.detail.discovery) --
// `records` counts every record the discovery pass emitted, auth included.
// "Legacy" means NO records at all (a mocked service): the real client always
// emits an auth record first, so records without any search sent is an error
// ("no search sent"), never a quiet no_candidates. `statuses` is an HTTP status
// histogram over ALL requests, not just the few kept in `calls`.

export interface DiscoverySlotSummary {
  label: string;
  via: string;
  outcome: string;
  reason: string;
  returned?: number;
  total?: number;
  eligible: number;
  gated: { [k: string]: number };
  readsUsed: number;
  readsFailed: number;
  fallbackFrom?: string;
}

export interface DiscoverySummary {
  records: number;
  auth: OffAuthState;
  requests: number;
  byOutcome: { [outcome: string]: number };
  /** "200", "503", ... or the reason ("timeout", "network") when no response arrived. */
  statuses: { [status: string]: number };
  slots: DiscoverySlotSummary[];
  failedSlots: number;
  fallbackUsed: boolean;
  calls: Array<{ host: string; kind: string; label: string; attempt: number; status: number | null; ms: number; outcome: string; reason: string }>;
}

const MAX_CALLS_KEPT = 20;
const FAILED_OUTCOME: { [o: string]: boolean } = { throttled: true, blocked: true, error: true };

/** Allow-list copy: never URLs, headers, cookies or bodies. */
export function summarizeDiscovery(records: DiscoveryRecord[]): DiscoverySummary {
  const s: DiscoverySummary = {
    records: records.length,
    auth: "anonymous",
    requests: 0,
    byOutcome: {},
    statuses: {},
    slots: [],
    failedSlots: 0,
    fallbackUsed: false,
    calls: [],
  };
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    if (r.type === "auth") {
      s.auth = r.state;
    } else if (r.type === "request") {
      s.requests++;
      s.byOutcome[r.outcome] = (s.byOutcome[r.outcome] || 0) + 1;
      const st = r.status === null || r.status === undefined ? r.reason : String(r.status);
      s.statuses[st] = (s.statuses[st] || 0) + 1;
      if (s.calls.length < MAX_CALLS_KEPT) {
        s.calls.push({ host: r.host, kind: r.kind, label: r.label, attempt: r.attempt, status: r.status, ms: r.ms, outcome: r.outcome, reason: r.reason });
      }
    } else {
      s.slots.push({
        label: r.label,
        via: r.via,
        outcome: r.outcome,
        reason: r.reason,
        returned: r.returned,
        total: r.total,
        eligible: r.eligible,
        gated: r.gated,
        readsUsed: r.readsUsed,
        readsFailed: r.readsFailed,
        fallbackFrom: r.fallbackFrom,
      });
      if (FAILED_OUTCOME[r.outcome]) s.failedSlots++;
      if (r.via === "sal") s.fallbackUsed = true;
    }
  }
  return s;
}

/** True when discovery ran and left part of the supply unknown. */
export function discoveryFailed(s: DiscoverySummary | null | undefined): boolean {
  if (!s || s.records === 0) return false;
  return s.failedSlots > 0 || s.slots.length === 0;
}

/** Zero candidates: was the supply really empty, or unknown? */
export function emptyRunVerdict(s: DiscoverySummary): { outcome: "error" | "no_candidates"; legacy: boolean; message?: string } {
  if (s.records === 0) return { outcome: "no_candidates", legacy: true }; // mocked/legacy service
  if (discoveryFailed(s)) {
    const reasons: string[] = [];
    for (let i = 0; i < s.slots.length; i++) {
      const sl = s.slots[i];
      if (FAILED_OUTCOME[sl.outcome] && reasons.indexOf(sl.reason) < 0) reasons.push(sl.reason);
    }
    return {
      outcome: "error",
      legacy: false,
      message: s.failedSlots + " of " + s.slots.length + " discovery searches unanswered (" + (reasons.join(", ") || "no search sent") + "); supply unknown, not exhausted",
    };
  }
  return { outcome: "no_candidates", legacy: false };
}

// -- Daily run outcome --

export interface DailyRunFacts {
  counts: IngestRunCounts;
  /** Products this run tried to ingest: queue claims plus discovered candidates. */
  candidates: number;
  /** null when discovery was not called (the queue covered the run). */
  discovery: DiscoverySummary | null;
  dedupErrors: number;
  /** Set when fetchDailyProducts threw: supply unknown even if no record was emitted. */
  discoveryError?: string;
}

/**
 * One rule for every daily run:
 * - nothing to do: no_candidates ONLY when every search was answered; failed
 *   searches or failed duplicate checks are an error (supply unknown);
 * - otherwise by counts (ingestOutcome), except that a run which created
 *   nothing while its searches failed is an error, never ok.
 * A productive run whose searches partly failed keeps ok/partial: the
 * failure is recorded in detail.summary and surfaced by monitoring.
 */
export function dailyRunOutcome(f: DailyRunFacts): { outcome: Exclude<IngestOutcome, "running">; message?: string } {
  if (f.candidates === 0) {
    if (f.discoveryError) return { outcome: "error", message: "discovery failed: " + f.discoveryError };
    if (f.dedupErrors > 0) return { outcome: "error", message: f.dedupErrors + " duplicate check(s) failed; candidates skipped" };
    if (f.discovery) {
      const v = emptyRunVerdict(f.discovery);
      if (v.outcome === "error") return { outcome: "error", message: v.message };
    }
    return { outcome: "no_candidates" };
  }
  const base = ingestOutcome(f.counts);
  if ((f.counts.productsCreated ?? 0) === 0 && (discoveryFailed(f.discovery) || !!f.discoveryError)) {
    return { outcome: "error", message: "nothing created and " + (f.discovery ? f.discovery.failedSlots : 0) + " discovery search(es) unanswered" };
  }
  return { outcome: base };
}

// -- detail.summary: the small, public-safe part of a run's detail --

export interface QueueRunCounts {
  claimed: number;
  enqueued: number;
  released: number;
  failed: number;
}

export interface RunSummary {
  v: 1;
  searches: number;
  searchFailedSlots: number;
  searchFailed: boolean;
  throttled: boolean;
  statuses: { [status: string]: number };
  candidates: number;
  queue: QueueRunCounts;
}

export function buildRunSummary(discovery: DiscoverySummary | null, candidates: number, queue: QueueRunCounts, discoveryError?: string): RunSummary {
  const by = discovery ? discovery.byOutcome : {};
  return {
    v: 1,
    searches: discovery ? discovery.requests : 0,
    searchFailedSlots: discovery ? discovery.failedSlots : 0,
    searchFailed: discoveryFailed(discovery) || !!discoveryError,
    throttled: (by.throttled || 0) + (by.blocked || 0) > 0,
    statuses: discovery ? discovery.statuses : {},
    candidates: candidates,
    queue: queue,
  };
}

// -- Exhausted search slots: no schema, read from recent run detail --

/** A label answered with nothing eligible this many times in a row is skipped... */
export const EXHAUSTED_AFTER = 2;
/** ...until its last dry answer is this old; then it gets one more try. */
export const EXHAUSTED_RETRY_DAYS = 14;
/** Never skip more than this many labels in one run (the plan always keeps searches to make). */
export const MAX_SKIP_LABELS = 4;

/** `runs`: newest first, any trigger; each with detail.discovery when it had one. */
export function exhaustedSlotLabels(runs: Array<{ startedAt: string; discovery: DiscoverySummary | null }>, nowMs: number): string[] {
  const seen: { [label: string]: { dry: number; open: boolean; lastAt: number } } = {};
  const order: string[] = [];
  runs.forEach((run) => {
    if (!run.discovery) return;
    const at = Date.parse(run.startedAt);
    run.discovery.slots.forEach((sl) => {
      let e = seen[sl.label];
      if (!e) {
        e = seen[sl.label] = { dry: 0, open: true, lastAt: at };
        order.push(sl.label);
      }
      if (!e.open) return;
      // Only OFF/OBF's own answers count as dry. A Search-a-licious stand-in is
      // capped by its read budget, so "nothing eligible" there does not show
      // the page is dry.
      const answered = (sl.outcome === "ok" || sl.outcome === "empty") && sl.via !== "sal";
      if (answered && sl.eligible === 0) e.dry++;
      else e.open = false; // failed, stand-in or productive: the streak ends here
    });
  });
  return order
    .filter((l) => seen[l].dry >= EXHAUSTED_AFTER && nowMs - seen[l].lastAt < EXHAUSTED_RETRY_DAYS * 86400000)
    .slice(0, MAX_SKIP_LABELS);
}

// -- Seven-day discovery aggregate (for /api/admin/cron-status) --

export interface DiscoveryAggregate {
  runs: number;
  runsWithDiscovery: number;
  searches: number;
  failedSlots: number;
  searchFailedRuns: number;
  throttledRuns: number;
  fallbackRuns: number;
  statuses: { [status: string]: number };
  failReasons: { [reason: string]: number };
}

/** Counts only: no product names, no ingredient text. */
export function aggregateDiscovery(runs: Array<{ discovery: DiscoverySummary | null }>): DiscoveryAggregate {
  const a: DiscoveryAggregate = {
    runs: runs.length,
    runsWithDiscovery: 0,
    searches: 0,
    failedSlots: 0,
    searchFailedRuns: 0,
    throttledRuns: 0,
    fallbackRuns: 0,
    statuses: {},
    failReasons: {},
  };
  runs.forEach((r) => {
    const d = r.discovery;
    if (!d) return;
    a.runsWithDiscovery++;
    a.searches += d.requests;
    a.failedSlots += d.failedSlots;
    if (discoveryFailed(d)) a.searchFailedRuns++;
    if ((d.byOutcome.throttled || 0) + (d.byOutcome.blocked || 0) > 0) a.throttledRuns++;
    if (d.fallbackUsed) a.fallbackRuns++;
    Object.keys(d.statuses || {}).forEach((k) => {
      a.statuses[k] = (a.statuses[k] || 0) + d.statuses[k];
    });
    d.slots.forEach((sl) => {
      if (FAILED_OUTCOME[sl.outcome]) a.failReasons[sl.reason] = (a.failReasons[sl.reason] || 0) + 1;
    });
  });
  return a;
}
