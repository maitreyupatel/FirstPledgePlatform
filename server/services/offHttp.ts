/**
 * HTTP access to Open Food Facts (OFF), Open Beauty Facts (OBF) and
 * Search-a-licious (SAL): honest User-Agent, timeout, pacing, bounded retry
 * with jittered backoff, Retry-After, and the classification that separates
 * "throttled / failed" from "genuinely empty".
 *
 * Anonymous access only. OFF also offers account sessions (a session cookie
 * takes a client out of the anonymous search bucket); that is a separate,
 * owner-gated change and nothing here sends credentials or cookies.
 *
 * TS target is ES5 (tsconfig sets none): no y/s/u regex flags, no named
 * groups or lookbehind, no for-of over Map/Set - plain objects and arrays.
 */
export type OffHost = "off" | "obf" | "sal";
export type OffKind = "search" | "read";
export type OffOutcome = "ok" | "empty" | "throttled" | "blocked" | "error";
/** Only anonymous access exists today; the record is kept so a later account login can report its state. */
export type OffAuthState = "anonymous";

export const OFF_ORIGIN = "https://world.openfoodfacts.org";
export const OBF_ORIGIN = "https://world.openbeautyfacts.org";
export const SAL_ORIGIN = "https://search.openfoodfacts.org";
const ACCOUNT_WALL_MARKER = "Open Food Facts account"; // 503 page title, 2026-12

const APP_TOKEN = "FirstPledgePlatform/1.1";
const APP_URL = "https://github.com/maitreyupatel/FirstPledgePlatform";
const SAFE_CONTACT = /^[A-Za-z0-9._%+@:\/-]{3,120}$/;

/** OFF asks for "AppName/Version (ContactEmail)". Default contact: the repo URL.
 *  OFF_CONTACT may name a project/role address - never a personal one. */
export function offUserAgent(contact?: string): string {
  const c = (contact || "").trim();
  return APP_TOKEN + " (" + (SAFE_CONTACT.test(c) ? c : "+" + APP_URL) + ")";
}

/** Environment switches for OFF access. Lives here (not in the service module)
 *  so callers that mock the service module still get the real function. */
export interface OffEnvOptions {
  /** OFF_CONTACT: a project/role contact for the User-Agent. */
  contact?: string;
  /** OFF_SAL_FALLBACK=false switches the Search-a-licious stand-in off. */
  salFallback: boolean;
}
export function offServiceOptionsFromEnv(env: { [key: string]: string | undefined }): OffEnvOptions {
  return { contact: env.OFF_CONTACT, salFallback: env.OFF_SAL_FALLBACK !== "false" };
}

/** Start-to-start gap per host, and rolling 60 s caps per host:kind that keep
 *  ANY caller (cron or scripts) under OFF's documented 10 searches and
 *  15 product reads per minute per IP. */
export const MIN_GAP_MS: { [host: string]: number } = { off: 2000, obf: 2000, sal: 1000 };
export const PER_MINUTE_CAP: { [bucket: string]: number } = {
  "off:search": 8, "obf:search": 8, "sal:search": 20, "off:read": 12, "obf:read": 12,
};
export const RETRY_AFTER_MAX_MS = 10_000; // longer: stop using that host for this run
export const MIN_TIME_LEFT_MS = 3_000;    // never start a request/wait this close to the deadline

export function parseRetryAfterMs(value: string | null | undefined, nowMs: number): number | undefined {
  if (!value) return undefined;
  const v = value.trim();
  if (/^\d+$/.test(v)) return parseInt(v, 10) * 1000;
  const t = Date.parse(v);
  return isNaN(t) ? undefined : Math.max(0, t - nowMs);
}

/** OFF docs: "wait a few seconds before the first retry, then double the delay
 *  at each attempt, adding some random jitter". retryNumber is 1-based. */
export function backoffDelayMs(retryNumber: number, random: () => number, baseMs = 2000, capMs = 10_000): number {
  const exp = baseMs * Math.pow(2, Math.max(0, retryNumber - 1));
  return Math.min(capMs, Math.round(exp * (1 + random())));
}

export interface OffResponseFacts {
  host: OffHost; kind: OffKind;
  status: number | null;               // null: no HTTP response
  failure?: "timeout" | "network";
  contentType: string;                 // "" when unknown (test doubles)
  json?: any;                          // parsed body when it was JSON
  textSample?: string;                 // first 4 KB of a non-JSON body
  retryAfter?: string | null;
  page?: number; pageSize?: number;
}
export interface OffClassified {
  outcome: OffOutcome; reason: string; retryable: boolean;
  retryAfterMs?: number; items?: any[]; total?: number;
}

export function classifyOffResponse(f: OffResponseFacts, nowMs: number): OffClassified {
  if (f.status === null) return { outcome: "error", reason: f.failure || "network", retryable: true };
  const s = f.status;
  const retryAfterMs = parseRetryAfterMs(f.retryAfter, nowMs);
  const sample = f.textSample || "";
  if (s === 429) return { outcome: "throttled", reason: "http_429", retryable: true, retryAfterMs: retryAfterMs };
  if (s === 503) {
    const wall = sample.indexOf(ACCOUNT_WALL_MARKER) >= 0;
    if (f.host !== "sal" && (wall || f.contentType.indexOf("html") >= 0)) {
      return { outcome: "throttled", reason: wall ? "anon_search_wall" : "http_503", retryable: true, retryAfterMs: retryAfterMs };
    }
    return { outcome: "error", reason: f.host === "sal" ? "sal_unavailable" : "http_503", retryable: true, retryAfterMs: retryAfterMs };
  }
  if (s === 403) return { outcome: "blocked", reason: "http_403", retryable: false };
  if (s >= 500) return { outcome: "error", reason: "http_" + s, retryable: true, retryAfterMs: retryAfterMs };
  if (s >= 300 && s < 400) return { outcome: "error", reason: "redirect_" + s, retryable: false };
  if (s >= 400) return { outcome: "error", reason: "http_" + s, retryable: false };
  const j = f.json;
  if (j === undefined || j === null || typeof j !== "object") return { outcome: "error", reason: "not_json", retryable: false };
  if (f.kind === "read") {
    if (j.status === 1 && j.product && typeof j.product === "object") return { outcome: "ok", reason: "found", retryable: false, items: [j.product] };
    if (j.status === 0) return { outcome: "empty", reason: "not_found", retryable: false, items: [] };
    return { outcome: "error", reason: "bad_shape", retryable: false };
  }
  const items = f.host === "sal" ? j.hits : j.products;
  if (!Array.isArray(items)) return { outcome: "error", reason: f.host === "sal" && j.errors ? "sal_error" : "bad_shape", retryable: false };
  const total = typeof j.count === "number" ? j.count : undefined;
  if (items.length > 0) return { outcome: "ok", reason: "results", retryable: false, items: items, total: total };
  if (f.host === "sal" && j.timed_out === true) return { outcome: "error", reason: "sal_timed_out", retryable: true, items: items, total: total };
  if (total === undefined) return { outcome: "empty", reason: "empty_uncounted", retryable: false, items: items };
  if (total === 0) return { outcome: "empty", reason: "no_matches", retryable: false, items: items, total: total };
  if (((f.page || 1) - 1) * (f.pageSize || 1) >= total) return { outcome: "empty", reason: "past_end", retryable: false, items: items, total: total };
  return { outcome: "error", reason: "inconsistent_empty", retryable: true, items: items, total: total };
}

export interface OffRequestRecord {
  type: "request"; host: OffHost; kind: OffKind; label: string; attempt: number;
  status: number | null; ms: number; outcome: OffOutcome; reason: string;
  returned?: number; total?: number; retryAfterS?: number;
}
export interface OffSlotRecord {
  type: "slot"; label: string; via: OffHost; outcome: OffOutcome; reason: string;
  returned?: number; total?: number; eligible: number; gated: { [reason: string]: number };
  readsUsed: number; readsFailed: number; fallbackFrom?: string;
}
export interface OffAuthRecord { type: "auth"; state: OffAuthState; }
export type DiscoveryRecord = OffRequestRecord | OffSlotRecord | OffAuthRecord;

export interface OffHttpOptions {
  fetchImpl?: (url: string, init?: any) => Promise<any>; // resolved per call: vi.stubGlobal keeps working
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
  timeoutMs?: number;                                  // default 10 000
  contact?: string;
  onRecord?: (r: DiscoveryRecord) => void;
  deadlineAt?: number;
  budget?: { [bucket: string]: number };               // per "host:kind", retries included; none = unbounded (scripts)
}
export interface OffRequestSpec {
  host: OffHost; kind: OffKind; url: string; label: string;
  page?: number; pageSize?: number; maxAttempts?: number;
}

async function readFacts(res: any, spec: OffRequestSpec): Promise<OffResponseFacts> {
  const status = typeof res.status === "number" ? res.status : res.ok ? 200 : 500;
  const h = res.headers && typeof res.headers.get === "function" ? res.headers : null;
  const facts: OffResponseFacts = {
    host: spec.host, kind: spec.kind, status: status,
    contentType: (h && h.get("content-type")) || "",
    retryAfter: h ? h.get("retry-after") : null,
    page: spec.page, pageSize: spec.pageSize,
  };
  try {
    if (typeof res.text === "function") {
      const text: string = await res.text();
      try { facts.json = JSON.parse(text); } catch (_e) { facts.textSample = text.slice(0, 4096); }
    } else if (typeof res.json === "function") {
      facts.json = await res.json(); // test doubles: { ok, json }
    }
  } catch (_e) { /* unreadable body: a 2xx becomes not_json */ }
  return facts;
}

export class OffHttpClient {
  private lastStart: { [host: string]: number } = {};
  private starts: { [bucket: string]: number[] } = {};
  private cooling: { [host: string]: string } = {};
  private used: { [bucket: string]: number } = {};

  constructor(private readonly o: OffHttpOptions = {}) {}

  private now(): number { return this.o.now ? this.o.now() : Date.now(); }
  private sleep(ms: number): Promise<void> {
    return this.o.sleep ? this.o.sleep(ms) : new Promise<void>((r) => setTimeout(r, ms));
  }
  private rand(): number { return this.o.random ? this.o.random() : Math.random(); }
  private emit(r: DiscoveryRecord): void {
    if (!this.o.onRecord) return;
    try { this.o.onRecord(r); } catch (_e) { /* telemetry never breaks discovery */ }
  }

  /** No budget: unbounded (scripts). A given budget is an allow-list per "host:kind":
   *  a search or read bucket it does not name gets 0 requests. */
  private budgetLeft(kind: OffKind, host: OffHost): boolean {
    const b = this.o.budget;
    if (!b) return true;
    const bucket = host + ":" + kind;
    return (this.used[bucket] || 0) < (b[bucket] || 0);
  }
  isCooling(host: OffHost): boolean { return !!this.cooling[host]; }
  unavailableReason(kind: OffKind, host: OffHost): string {
    if (this.cooling[host]) return this.cooling[host];
    return this.budgetLeft(kind, host) ? "deadline" : "budget";
  }
  /** True when a request to this host can start now and still begin 3 s before the
   *  deadline, counting the host gap and rolling cap it would first have to wait out
   *  (pace refuses on the same arithmetic, so the two never disagree). */
  canSend(kind: OffKind, host: OffHost): boolean {
    if (this.cooling[host] || !this.budgetLeft(kind, host)) return false;
    if (this.o.deadlineAt !== undefined) {
      const now = this.now();
      if (now + this.paceWait(host, host + ":" + kind, now).wait + MIN_TIME_LEFT_MS > this.o.deadlineAt) return false;
    }
    return true;
  }

  /** How long a request to this host must wait before it may start, and the recent starts it was judged on. */
  private paceWait(host: OffHost, bucket: string, now: number): { wait: number; recent: number[] } {
    let wait = 0;
    const last = this.lastStart[host];
    if (last !== undefined) wait = Math.max(wait, last + (MIN_GAP_MS[host] || 0) - now);
    const recent = (this.starts[bucket] || []).filter((t) => now - t < 60_000);
    const cap = PER_MINUTE_CAP[bucket];
    if (cap && recent.length >= cap) wait = Math.max(wait, recent[0] + 60_000 - now);
    return { wait: wait, recent: recent };
  }

  /** Waits out the host gap and the rolling cap, then claims the start slot.
   *  False (nothing waited, nothing claimed) when waiting would carry the start
   *  into the last 3 s before the deadline. */
  private async pace(host: OffHost, bucket: string): Promise<boolean> {
    const now = this.now();
    const p = this.paceWait(host, bucket, now);
    if (this.o.deadlineAt !== undefined && now + p.wait + MIN_TIME_LEFT_MS > this.o.deadlineAt) return false;
    if (p.wait > 0) await this.sleep(p.wait);
    const t = this.now();
    this.lastStart[host] = t;
    p.recent.push(t);
    this.starts[bucket] = p.recent;
    return true;
  }

  /** Classified request with bounded retry. Never throws for HTTP reasons. */
  async request(spec: OffRequestSpec): Promise<OffClassified> {
    const max = Math.max(1, spec.maxAttempts || 2);
    let last: OffClassified = { outcome: "error", reason: "not_sent", retryable: false };
    for (let attempt = 1; attempt <= max; attempt++) {
      if (!this.canSend(spec.kind, spec.host)) {
        return attempt === 1 ? { outcome: "error", reason: "not_sent:" + this.unavailableReason(spec.kind, spec.host), retryable: false } : last;
      }
      const bucket = spec.host + ":" + spec.kind;
      if (!(await this.pace(spec.host, bucket))) {
        return attempt === 1 ? { outcome: "error", reason: "not_sent:deadline", retryable: false } : last;
      }
      this.used[bucket] = (this.used[bucket] || 0) + 1;
      last = await this.once(spec, attempt);
      if (last.outcome === "blocked" || (last.retryAfterMs !== undefined && last.retryAfterMs > RETRY_AFTER_MAX_MS)) {
        this.cooling[spec.host] = last.reason; // no more requests to this host this run
        return last;
      }
      if (!last.retryable || attempt === max) return last;
      if (!this.budgetLeft(spec.kind, spec.host)) return last; // no budget for a retry: do not wait for nothing
      let wait = backoffDelayMs(attempt, () => this.rand());
      if (last.retryAfterMs !== undefined) wait = Math.max(wait, last.retryAfterMs);
      if (this.o.deadlineAt !== undefined && this.now() + wait + MIN_TIME_LEFT_MS > this.o.deadlineAt) return last;
      await this.sleep(wait);
    }
    return last;
  }

  private async once(spec: OffRequestSpec, attempt: number): Promise<OffClassified> {
    const started = this.now();
    const headers: { [k: string]: string } = { "User-Agent": offUserAgent(this.o.contact), Accept: "application/json" };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.o.timeoutMs || 10_000);
    let facts: OffResponseFacts;
    try {
      const f = this.o.fetchImpl || fetch;
      const res = await f(spec.url, { method: "GET", headers: headers, redirect: "manual", signal: controller.signal });
      facts = await readFacts(res, spec);
    } catch (_e) {
      facts = { host: spec.host, kind: spec.kind, status: null, failure: controller.signal.aborted ? "timeout" : "network", contentType: "" };
    } finally {
      clearTimeout(timer);
    }
    const c = classifyOffResponse(facts, this.now());
    // Allow-listed fields only: never the URL, headers, cookie or body.
    this.emit({
      type: "request", host: spec.host, kind: spec.kind, label: spec.label, attempt: attempt,
      status: facts.status, ms: this.now() - started, outcome: c.outcome, reason: c.reason,
      returned: c.items ? c.items.length : undefined, total: c.total,
      retryAfterS: c.retryAfterMs !== undefined ? Math.round(c.retryAfterMs / 1000) : undefined,
    });
    return c;
  }

  /** Legacy path for the public fetchBy* methods used by server/scripts:
   *  UA + timeout + pacing, default redirect handling, no retry/classification. */
  async fetchRaw(url: string, host: OffHost, kind: OffKind): Promise<Response> {
    await this.pace(host, host + ":" + kind);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.o.timeoutMs || 10_000);
    try {
      const f = this.o.fetchImpl || fetch;
      return await f(url, { headers: { "User-Agent": offUserAgent(this.o.contact) }, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }
}
