import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Constant-time secret comparison (backlog E4.12). Hashing both sides first
 * gives equal-length buffers, so neither the content nor the length of the
 * secret leaks through response timing. Shared by the admin API key check
 * (middleware/auth.ts) and the cron secret check (routes/cron.ts).
 */
export function secretsMatch(provided: string, expected: string): boolean {
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}
