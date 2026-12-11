// Production health watch: fetch /api/health, decide fail / warn / ok, write a
// Markdown report and the step outputs. Used by .github/workflows/health-watch.yml
// and imported by tests/server/health-watch-script.test.ts.
//
// Plain Node (>= 20), no dependencies, so the workflow needs no npm install.
// It never exits non-zero on an unhealthy result: the workflow's issue step
// must still run, and a later step fails the job.

import { appendFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const DEFAULT_HEALTH_URL = "https://maitreyupatel-first-pledgeplatform.vercel.app/api/health";

// Watch-side stricter check: the watch runs after the 09:00 UTC cron, so a
// last scheduled run older than 24.5h means TODAY's run never happened.
export const MISSED_TODAY_HOURS = 24.5;

// Every code the server or the watch can report, with the action to take.
export const MESSAGES = {
  api_unreachable: "GET /api/health did not answer 200. Check the Vercel deployment and its logs.",
  bad_response: "/api/health did not return the expected JSON. A deploy may be broken.",
  missing_reasons: "/api/health has no reasons[] array: the server and this watch disagree on the contract.",
  catalog_unreadable: "/api/health could not read the catalog: database unreachable or credentials wrong.",
  catalog_empty: "No published product is visible. Check whether the products table was emptied.",
  catalog_stale: "No product of any status in 72h: the cron runs but nothing lands. See recent_runs in /api/admin/cron-status.",
  run_log_unreadable: "/api/health could not read the cron run log (ingest_runs).",
  no_scheduled_run: "No scheduled daily-ingest run is recorded. Check the Vercel cron and the '[ingest_runs] start not recorded' log line.",
  ingest_overdue: "The last scheduled daily-ingest run started more than 26h ago.",
  ingest_missed_today: "daily-ingest did not run today (last scheduled run more than 24.5h ago). Check the Vercel cron config and logs.",
  last_run_error: "The last daily-ingest run ended 'error'. See recent_runs in /api/admin/cron-status.",
  last_run_killed: "The last daily-ingest run was killed before it finished (platform time limit).",
  simulated_failure: "Simulated failure requested through workflow_dispatch (test of the issue path).",
  watch_error: "The health watch script itself crashed. See the run log.",
};

const WARN_CODES = ["last_run_error", "last_run_killed"];

function add(list, code, detail) {
  if (list.some((x) => x.code === code)) return;
  const base = MESSAGES[code] ?? `Server reported '${code}'.`;
  list.push({ code, message: detail ? `${base} (${detail})` : base });
}

/**
 * Pure decision. Server reasons always fail; server warnings warn; the watch
 * re-checks the raw fields too (defence in depth: a server that stops
 * deriving a reason must not turn the watch green).
 */
export function evaluateHealth({ httpCode, bodyText, simulateFailure = false }) {
  const fails = [];
  const warns = [];
  let body = null;
  if (simulateFailure) add(fails, "simulated_failure");

  if (httpCode !== 200) {
    add(fails, "api_unreachable", httpCode ? `HTTP ${httpCode}` : "no response");
    return finish(fails, warns, body);
  }
  try {
    body = JSON.parse(bodyText);
  } catch {
    add(fails, "bad_response", "body is not JSON");
    return finish(fails, warns, null);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    add(fails, "bad_response", "body is not a JSON object");
    return finish(fails, warns, null);
  }
  if (body.status !== "ok" && body.status !== "degraded") {
    add(fails, "bad_response", `status '${body.status}'`);
  }

  // 1. Field checks first, so the issue shows their detail (same rules as
  //    server/services/healthStatus.ts, plus the timed check)
  const catalog = body.catalog;
  if (!catalog || typeof catalog !== "object" || catalog.error !== undefined) {
    add(fails, "catalog_unreadable");
  } else {
    if (catalog.published === 0) add(fails, "catalog_empty");
    if (catalog.stale === true) add(fails, "catalog_stale", `last product ${catalog.lastCreatedAt ?? "unknown"}`);
  }
  const ingest = body.ingest;
  if (ingest === null || ingest === undefined) {
    add(fails, "no_scheduled_run");
  } else if (typeof ingest !== "object" || ingest.error !== undefined) {
    add(fails, "run_log_unreadable");
  } else {
    if (ingest.stale === true) add(fails, "ingest_overdue", `last run ${ingest.lastRunAt}`);
    if (typeof ingest.hoursSinceLastRun === "number" && ingest.hoursSinceLastRun > MISSED_TODAY_HOURS) {
      add(fails, "ingest_missed_today", `last run ${ingest.lastRunAt}, ${ingest.hoursSinceLastRun}h ago`);
    }
    if (ingest.lastOutcome === "error") add(warns, "last_run_error");
    if (ingest.lastOutcome === "killed") add(warns, "last_run_killed");
  }

  // 2. The server's own verdict (duplicates of step 1 are skipped). An
  //    unknown reason still fails: a newer server knows better than this watch.
  if (Array.isArray(body.reasons)) {
    for (const code of body.reasons) {
      if (WARN_CODES.includes(code)) add(warns, String(code));
      else add(fails, String(code));
    }
  } else {
    add(fails, "missing_reasons");
  }
  if (Array.isArray(body.warnings)) {
    for (const code of body.warnings) add(warns, String(code));
  }
  return finish(fails, warns, body);
}

function finish(fails, warns, body) {
  return { result: fails.length > 0 ? "fail" : warns.length > 0 ? "warn" : "ok", fails, warns, body };
}

export function renderReport(evaluation, { url, runUrl, checkedAt }) {
  const lines = [];
  const headline =
    evaluation.result === "fail"
      ? "**Production is unhealthy.**"
      : evaluation.result === "warn"
        ? "**Production is healthy, with warnings.**"
        : "**Production is healthy again.**";
  lines.push(headline, "", `Checked ${checkedAt} by [this run](${runUrl}).`, "");
  if (evaluation.fails.length > 0) {
    lines.push("Failing checks:");
    for (const f of evaluation.fails) lines.push(`- \`${f.code}\`: ${f.message}`);
    lines.push("");
  }
  if (evaluation.warns.length > 0) {
    lines.push("Warnings:");
    for (const w of evaluation.warns) lines.push(`- \`${w.code}\`: ${w.message}`);
    lines.push("");
  }
  lines.push(`Response from ${url}:`, "", "```json", evaluation.body ? JSON.stringify(evaluation.body, null, 2) : "(no JSON body)", "```", "");
  lines.push("This issue is opened, updated and closed automatically by `.github/workflows/health-watch.yml`.");
  return lines.join("\n");
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchHealth(url, attempts = 3) {
  let last = { httpCode: 0, bodyText: "" };
  for (let i = 1; i <= attempts; i++) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": `FirstPledgePlatform-health-watch (+https://github.com/${process.env.GITHUB_REPOSITORY ?? ""})` },
        signal: AbortSignal.timeout(30_000),
      });
      last = { httpCode: res.status, bodyText: await res.text() };
      if (res.status === 200) return last;
    } catch (err) {
      last = { httpCode: 0, bodyText: String(err) };
    }
    if (i < attempts) await sleep(15_000); // a cold start or a blip must not open an issue
  }
  return last;
}

async function main() {
  const url = process.env.HEALTH_URL || DEFAULT_HEALTH_URL;
  const runUrl = `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`;
  let evaluation;
  try {
    const { httpCode, bodyText } = await fetchHealth(url);
    evaluation = evaluateHealth({ httpCode, bodyText, simulateFailure: process.env.SIMULATE === "fail" });
  } catch (err) {
    evaluation = finish([{ code: "watch_error", message: `${MESSAGES.watch_error} (${String(err)})` }], [], null);
  }
  const report = renderReport(evaluation, { url, runUrl, checkedAt: new Date().toISOString() });
  writeFileSync(process.env.REPORT_PATH || "health-report.md", report);
  for (const f of evaluation.fails) console.log(`::error::${f.code}: ${f.message}`);
  for (const w of evaluation.warns) console.log(`::warning::${w.code}: ${w.message}`);
  console.log(`result=${evaluation.result}`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report + "\n");
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `result=${evaluation.result}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.log(`::error::watch_error: ${String(err)}`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, "result=fail\n");
  });
}
