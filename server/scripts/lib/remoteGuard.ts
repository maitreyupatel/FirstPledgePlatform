/**
 * Write guard for maintenance scripts (2026-12 hardening).
 *
 * The developer .env points at the PRODUCTION project. A script that writes
 * (deletes, inserts, promotes) must not run against a remote project unless
 * the operator names that project for this one run, in the shell:
 *
 *   CONFIRM_SUPABASE_PROJECT_REF=<project-ref> npm run clear:database
 *
 * The confirmation is refused if it is stored in .env: a value that is always
 * present confirms nothing.
 */
export const CONFIRM_ENV = "CONFIRM_SUPABASE_PROJECT_REF";

const LOCAL_HOSTS = ["localhost", "127.0.0.1", "::1", "[::1]", "host.docker.internal"];
const SUPABASE_HOST = new RegExp("^([a-z0-9]{20})\\.supabase\\.(?:co|in)$");

export interface WriteTarget {
  host: string;
  ref: string | null;
  local: boolean;
}

export function describeWriteTarget(supabaseUrl: string | undefined): WriteTarget {
  if (!supabaseUrl || supabaseUrl.trim() === "") throw new Error("SUPABASE_URL is not set");
  let host: string;
  try {
    host = new URL(supabaseUrl.trim()).hostname.toLowerCase();
  } catch {
    throw new Error("SUPABASE_URL is not a valid URL");
  }
  const local = LOCAL_HOSTS.indexOf(host) !== -1 || /\.localhost$/.test(host);
  const m = SUPABASE_HOST.exec(host);
  return { host, ref: m ? m[1] : null, local };
}

export function assertWriteTargetConfirmed(opts: {
  script: string;
  env: Record<string, string | undefined>;
  dotenvParsed?: Record<string, string>;
}): WriteTarget {
  const target = describeWriteTarget(opts.env.SUPABASE_URL);
  if (target.local) return target;
  const expected = target.ref ?? target.host; // custom domain: the hostname is the confirmation
  if (opts.dotenvParsed && Object.prototype.hasOwnProperty.call(opts.dotenvParsed, CONFIRM_ENV)) {
    throw new Error(`${opts.script}: ${CONFIRM_ENV} is set in .env. Remove it; confirm each run in the shell instead.`);
  }
  if ((opts.env[CONFIRM_ENV] ?? "").trim() !== expected) {
    throw new Error(
      `${opts.script} refuses to write to the remote Supabase project "${expected}". ` +
        `If that is really intended, re-run with ${CONFIRM_ENV}=${expected} set in the shell for this run only.`,
    );
  }
  return target;
}
