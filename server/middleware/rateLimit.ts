/**
 * Rate limiting for /api (2026-12 hardening).
 *
 * Keying: req.ip first. With app.set("trust proxy", 1) (server/index.ts)
 * Express takes the RIGHT-most X-Forwarded-For entry, i.e. the one Vercel's
 * proxy wrote; Vercel documents that it overwrites X-Forwarded-For "to prevent
 * IP spoofing". x-vercel-forwarded-for (documented as identical) is only a
 * fallback for when req.ip is missing or not an IP: express-rate-limit's
 * default would then key every caller on the string "undefined", i.e. one
 * shared bucket. The LEFT-most entry of any list is never used: the client
 * controls it. If no key can be derived the request is not limited (fail
 * open) rather than thrown into one shared bucket.
 */
import type { Request, RequestHandler } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { isIP } from "node:net";

const MAX_IP_LENGTH = 64; // the longest IPv6 text form is 45 chars
const IPV6_SUBNET = 56; // express-rate-limit's default: one customer allocation

export type IpSource = "req.ip" | "x-vercel-forwarded-for" | "none";
type IpRequest = Pick<Request, "ip" | "headers">;

function validIp(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const v = value.trim();
  return v.length > 0 && v.length <= MAX_IP_LENGTH && isIP(v) !== 0 ? v : undefined;
}

function lastListEntry(header: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(header) ? header[header.length - 1] : header;
  if (typeof raw !== "string") return undefined;
  const parts = raw.split(",");
  return parts[parts.length - 1];
}

/** "::ffff:203.0.113.7" and "203.0.113.7" are the same client. */
function unmapIpv4(ip: string): string {
  return ip.toLowerCase().indexOf("::ffff:") === 0 && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip;
}

export function clientIp(req: IpRequest): { ip?: string; source: IpSource } {
  const fromReq = validIp(req.ip);
  if (fromReq) return { ip: unmapIpv4(fromReq), source: "req.ip" };
  const fromVercel = validIp(lastListEntry(req.headers["x-vercel-forwarded-for"]));
  if (fromVercel) return { ip: unmapIpv4(fromVercel), source: "x-vercel-forwarded-for" };
  return { source: "none" };
}

export function rateLimitKey(req: IpRequest): string | undefined {
  const ip = clientIp(req).ip;
  return ip ? ipKeyGenerator(ip, IPV6_SUBNET) : undefined;
}

/** /api/health (monitors; memoized 60 s) is never limited; /api/cron has its own limiter. */
export function isGeneralLimitExempt(req: Pick<Request, "baseUrl" | "path">): boolean {
  const p = ((req.baseUrl || "") + (req.path || "")).toLowerCase().replace(/\/+$/, "");
  return p === "/api/health" || p === "/api/cron" || p.indexOf("/api/cron/") === 0;
}

let keySourceLogged = false;
function logKeySourceOnce(req: IpRequest): void {
  if (keySourceLogged || process.env.VITEST) return;
  keySourceLogged = true;
  const c = clientIp(req);
  const vercel = validIp(lastListEntry(req.headers["x-vercel-forwarded-for"]));
  // Booleans only: never an address.
  console.log(
    `rate-limit: key source=${c.source}; x-vercel-forwarded-for present=${!!vercel}; ` +
      `agrees with key=${!!vercel && !!c.ip && unmapIpv4(vercel) === c.ip}`,
  );
}

export function createIpLimiter(opts: {
  windowMs: number;
  limit: number;
  exempt?: (req: Request) => boolean;
}): RequestHandler {
  const exempt = opts.exempt;
  return rateLimit({
    windowMs: opts.windowMs,
    limit: opts.limit,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    keyGenerator: (req) => rateLimitKey(req) ?? "unkeyed", // never used: skip() drops unkeyed requests
    skip: (req) => {
      logKeySourceOnce(req);
      return (exempt ? exempt(req) : false) || rateLimitKey(req) === undefined;
    },
    handler: (_req, res, _next, options) => {
      res.status(options.statusCode).json({ error: "Too many requests. Please try again later." });
    },
  });
}

/** API_RATE_LIMIT_PER_MIN: default 300; "0" disables (emergency switch; needs a redeploy). */
export function apiLimitPerMinute(env: Record<string, string | undefined> = process.env): number {
  const n = parseInt(env.API_RATE_LIMIT_PER_MIN ?? "300", 10);
  return Number.isFinite(n) && n >= 0 ? n : 300;
}

const perMinute = apiLimitPerMinute();
const passThrough: RequestHandler = (_req, _res, next) => next();

/** All of /api except health and cron: 300 requests/min per client IP (IPv6: per /56). */
export const apiLimiter: RequestHandler =
  perMinute === 0
    ? passThrough
    : createIpLimiter({ windowMs: 60_000, limit: perMinute, exempt: isGeneralLimitExempt });

/**
 * /api/cron/*: Vercel's scheduler calls 1x/day + 1x/week. 6/hour per IP never
 * touches it, but bounds abuse by anyone holding the (leaked, rotation
 * pending) CRON_SECRET: each daily-ingest run spends AI budget and
 * routes/cron.ts caps a run at 2 products with no per-day guard. Failed (401)
 * attempts count too.
 */
export const cronLimiter: RequestHandler = createIpLimiter({ windowMs: 60 * 60_000, limit: 6 });
