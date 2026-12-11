/**
 * Per-run pipeline bookkeeping: pure, no I/O.
 *
 * One PipelineRun exists per cron run (or per ad hoc request) and is passed
 * down the call chain, never stored on the shared AIVettingService singleton
 * (two invocations may overlap on one warm instance). It does two jobs:
 *
 *  1. Sticky failure. A fatal answer from a layer (401/403, a dead CSE key,
 *     a Cloudflare challenge, ...) disables that layer for the rest of the
 *     run after the FIRST occurrence; three transient failures in a row do
 *     the same. Provider auth failure, "every model gone" and a daily or
 *     non-retryable rate limit STOP the run.
 *  2. Telemetry. Per-layer calls / ok / miss / failures / skipped / fallbacks
 *     are serialised by toJSON() into ingest_runs.detail.pipeline (a JSONB
 *     column, so no migration).
 *
 * Only short reason codes reach telemetry: never a message or a URL (the CSE
 * request URL carries the API key).
 */

import type { ProductType } from "@shared/types";

export type LayerId = "provider" | "cse" | "ewg" | "pubchem" | "wikipedia";
export type LayerOutcome = "ok" | "miss" | "transient" | "fatal" | "rate_limited";
export type StopReason = "deadline" | "rate_limit" | "provider_auth" | "provider_gone" | "provider_unavailable";
export type ProviderErrorKind = "auth" | "model_gone" | "rate_limit" | "truncated" | "invalid_output" | "transient";
export type LockDecision = "new" | "forced" | "authoritative" | "unsettled" | "accepted" | "kept";

export interface LayerStats {
  /** Requests actually sent. */
  calls: number;
  /** Answered with usable data. */
  ok: number;
  /** Answered "nothing found" (name 404, zero search items). */
  miss: number;
  /** transient + fatal + rate_limited. */
  failures: number;
  /** Wanted but not sent: disabled for this run, or a client-side breaker open. */
  skipped: number;
  /** The analysis went on without this layer's data because of a failure or a skip. */
  fallbacks: number;
  /** Not configured or switched off (unset keys, EWG_LOOKUP, EVIDENCE_LOOKUP). */
  off: boolean;
  disabled: { reason: string; status: number | null; afterCalls: number } | null;
}

/** What a layer client needs. Cheap; never throws. */
export interface LayerGate {
  allows(layer: LayerId): boolean;
  skip(layer: LayerId): void;
  report(layer: LayerId, outcome: LayerOutcome, info?: { status?: number | null; reason?: string }): void;
  fallback(layer: LayerId): void;
  markOff(layer: LayerId): void;
}

/** Gate for callers that have no run: everything allowed, nothing recorded. */
export const OPEN_GATE: LayerGate = {
  allows: () => true,
  skip: () => undefined,
  report: () => undefined,
  fallback: () => undefined,
  markOff: () => undefined,
};

const LAYERS: LayerId[] = ["provider", "cse", "ewg", "pubchem", "wikipedia"];
export const TRANSIENT_LIMIT = 3;
const LIST_CAP = 20;
const REASON_RE = new RegExp("^[a-z0-9_]{1,40}$");

/** Only short codes reach telemetry: never a message or a URL (the CSE URL carries the API key). */
export function reasonCode(raw: unknown, fallback: string): string {
  const s = String(raw === undefined || raw === null ? "" : raw).toLowerCase();
  return REASON_RE.test(s) ? s : fallback;
}

const round2 = (n: unknown) => Math.round(Number(n) * 100) / 100;

export class PipelineRun implements LayerGate {
  readonly startedAt: number;
  stoppedBy: StopReason | null = null;
  readonly counts = { fresh: 0, cacheHits: 0, coalesced: 0, generic: 0, notCached: 0, degraded: 0 };
  readonly providerErrors: { [K in ProviderErrorKind]: number } = {
    auth: 0,
    model_gone: 0,
    rate_limit: 0,
    truncated: 0,
    invalid_output: 0,
    transient: 0,
  };
  readonly models: { [model: string]: number } = {};
  readonly tokens = { prompt: 0, completion: 0, reasoning: 0, maxTotalPerCall: 0 };
  readonly gate = { held: 0, floored: 0, corroborated: 0 };
  readonly lock = {
    new: 0,
    forced: 0,
    authoritative: 0,
    unsettled: 0,
    accepted: 0,
    kept: 0,
    challenges: [] as Array<{
      name: string;
      type: string;
      kept: string;
      keptConfidence: number;
      fresh: string;
      freshConfidence: number;
    }>,
  };
  readonly ins = {
    kept: 0,
    replaced: 0,
    stripped: 0,
    servedFixed: 0,
    flagged: [] as Array<{ name: string; code: string }>,
  };
  readonly citations: { [kind: string]: number } = {};
  private readonly layers = {} as { [K in LayerId]: LayerStats & { streak: number } };

  constructor(readonly job: string, now: number = Date.now()) {
    this.startedAt = now;
    LAYERS.forEach((id) => {
      this.layers[id] = { calls: 0, ok: 0, miss: 0, failures: 0, skipped: 0, fallbacks: 0, off: false, disabled: null, streak: 0 };
    });
  }

  allows(id: LayerId): boolean {
    const l = this.layers[id];
    if (l.off || l.disabled) return false;
    return !(id === "provider" && this.stoppedBy !== null && this.stoppedBy !== "deadline");
  }

  skip(id: LayerId): void {
    this.layers[id].skipped += 1;
  }

  fallback(id: LayerId): void {
    this.layers[id].fallbacks += 1;
  }

  markOff(id: LayerId): void {
    this.layers[id].off = true;
  }

  report(id: LayerId, outcome: LayerOutcome, info: { status?: number | null; reason?: string } = {}): void {
    const l = this.layers[id];
    l.calls += 1;
    if (outcome === "ok") {
      l.ok += 1;
      l.streak = 0;
      return;
    }
    if (outcome === "miss") {
      l.miss += 1;
      l.streak = 0;
      return;
    }
    l.failures += 1;
    if (outcome === "transient") {
      l.streak += 1;
      if (l.streak < TRANSIENT_LIMIT) return;
    }
    if (!l.disabled) {
      l.disabled = {
        reason: reasonCode(info.reason, outcome === "transient" ? "repeated_transient" : outcome),
        status: typeof info.status === "number" ? info.status : null,
        afterCalls: l.calls,
      };
    }
  }

  /** The first reason wins. */
  stop(reason: StopReason): void {
    if (this.stoppedBy === null) this.stoppedBy = reason;
  }

  get stopped(): boolean {
    return this.stoppedBy !== null;
  }

  addUsage(u: { model?: string; prompt?: number; completion?: number; reasoning?: number } | undefined): void {
    if (!u) return;
    const p = Number(u.prompt) || 0;
    const c = Number(u.completion) || 0;
    this.tokens.prompt += p;
    this.tokens.completion += c;
    this.tokens.reasoning += Number(u.reasoning) || 0;
    this.tokens.maxTotalPerCall = Math.max(this.tokens.maxTotalPerCall, p + c);
    if (u.model) this.models[u.model] = (this.models[u.model] || 0) + 1;
  }

  recordLock(
    decision: LockDecision,
    name: string,
    type: ProductType,
    incumbent: { status: string; confidence: number } | null,
    fresh: { status: string; confidence: number },
  ): void {
    this.lock[decision] += 1;
    if (decision === "kept" && incumbent && this.lock.challenges.length < LIST_CAP) {
      this.lock.challenges.push({
        name,
        type,
        kept: incumbent.status,
        keptConfidence: round2(incumbent.confidence),
        fresh: fresh.status,
        freshConfidence: round2(fresh.confidence),
      });
    }
  }

  recordIns(name: string, d: { kept: number; replaced: number; stripped: number; flagged: string[] }): void {
    this.ins.kept += d.kept;
    this.ins.replaced += d.replaced;
    this.ins.stripped += d.stripped;
    d.flagged.forEach((code) => {
      if (this.ins.flagged.length < LIST_CAP) this.ins.flagged.push({ name, code });
    });
  }

  recordCitation(kind: string): void {
    this.citations[kind] = (this.citations[kind] || 0) + 1;
  }

  /**
   * JSON.stringify calls toJSON with the property key (a string), so a
   * non-number argument means "now".
   */
  toJSON(now?: unknown) {
    const at = typeof now === "number" ? now : Date.now();
    const layers: { [k: string]: LayerStats } = {};
    LAYERS.forEach((id) => {
      const l = this.layers[id];
      layers[id] = {
        calls: l.calls,
        ok: l.ok,
        miss: l.miss,
        failures: l.failures,
        skipped: l.skipped,
        fallbacks: l.fallbacks,
        off: l.off,
        disabled: l.disabled,
      };
    });
    return {
      version: 1 as const,
      job: this.job,
      elapsedMs: at - this.startedAt,
      stoppedBy: this.stoppedBy,
      layers,
      counts: this.counts,
      providerErrors: this.providerErrors,
      models: this.models,
      tokens: this.tokens,
      gate: this.gate,
      lock: this.lock,
      ins: this.ins,
      citations: this.citations,
    };
  }
}

// ---------------------------------------------------------------------------
// Classification: one table, two functions
// ---------------------------------------------------------------------------

/**
 * 404 means "not found" for name lookups (PubChem, Wikipedia, an EWG slug)
 * and "gone" for fixed endpoints (CSE, a Groq model); hence the per-layer rule.
 */
export function classifyHttp(
  layer: LayerId,
  status: number,
  o: { hasData?: boolean; cfChallenge?: boolean } = {},
): { outcome: LayerOutcome; reason: string } {
  if (status === 429) return { outcome: "rate_limited", reason: "http_429" };
  if (status >= 500) return { outcome: "transient", reason: "http_5xx" };
  if (status === 401 || status === 403) {
    return { outcome: "fatal", reason: o.cfChallenge ? "cf_challenge" : "http_" + status };
  }
  if (status === 400 || status === 404) {
    return layer === "cse" ? { outcome: "fatal", reason: "http_" + status } : { outcome: "miss", reason: "not_found" };
  }
  if (status >= 200 && status < 300) return { outcome: o.hasData === false ? "miss" : "ok", reason: "ok" };
  return { outcome: "transient", reason: "http_other" };
}

export function statusOf(e: unknown): number | null {
  const s = e ? (e as { status?: unknown }).status : undefined;
  return typeof s === "number" ? s : null;
}

export function classifyProviderError(e: unknown): { kind: ProviderErrorKind; outcome: LayerOutcome; stop: StopReason | null } {
  const x = (e || {}) as {
    code?: string;
    status?: number;
    allModelsGone?: boolean;
    truncated?: boolean;
    invalidOutput?: boolean;
  };
  if (x.code === "RATE_LIMITED" || x.status === 429) return { kind: "rate_limit", outcome: "rate_limited", stop: "rate_limit" };
  if (x.status === 401 || x.status === 403) return { kind: "auth", outcome: "fatal", stop: "provider_auth" };
  if (x.allModelsGone === true) return { kind: "model_gone", outcome: "fatal", stop: "provider_gone" };
  if (x.truncated === true) return { kind: "truncated", outcome: "transient", stop: null };
  if (x.invalidOutput === true) return { kind: "invalid_output", outcome: "transient", stop: null };
  return { kind: "transient", outcome: "transient", stop: null };
}
