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
