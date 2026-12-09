// SitePulse daily check: read sitemaps, choose today's pages (plus test pages and
// yesterday's watch list), test them, compare each page with its normal range,
// confirm anything that got worse with two more tests, recheck only-slower pages the
// next day, group the same change across a site, add a draft fix, save the results
// and tell Lark (summary + alerts + weekly list).
//
// Usage:
//   node src/monitor.ts                      # today's daily selection, all sites
//   node src/monitor.ts --site D1CU --limit 5
//   node src/monitor.ts --mode full          # every page (slow, ~2 hours)
//   node src/monitor.ts --mode dry-run       # list pages only, no tests
//   node src/monitor.ts --weekly true        # also send the weekly list today
//
// Needs PAGESPEED_API_KEY (except dry-run). LARK_WEBHOOK_URL is optional.

import { mkdirSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { loadConfig, type Strategy } from "./config.ts";
import { applyExcludes, dayNumberUtc, fetchSitemapUrls, selectPages, type Selected } from "./pages.ts";
import { RateLimiter, errorStatus, runTest } from "./psi.ts";
import { sendCard, sendText } from "./lark.ts";
import { alertCard, summaryCard } from "./cards.ts";
import { buildMessage, passes, type ResultRow } from "./report.ts";
import { keyOf, recentByPage, runFiles } from "./history.ts";
import {
  DEFAULT_RULES, buildAlertMessage, buildBaseline, confirm, detect, explainCauses, templateKey,
  type Alert, type AlertRules, type Baseline, type Detection,
} from "./alerts.ts";
import { buildWeekly, latestIncludingErrors } from "./weekly.ts";
import { minutesThisMonth } from "./github.ts";
import { applyAccepted, loadPlaybook, playbookLines } from "./playbook.ts";
import { latestAny, needsRecheck, sharedGroups, sharedKey, watchList, type SharedGroup } from "./triage.ts";
import { PROVIDER_NAMES, chooseAi, draftFix } from "./ai.ts";

const { values: args } = parseArgs({
  options: {
    mode: { type: "string", default: "daily" }, // daily | full | dry-run
    site: { type: "string", default: "" }, // e.g. "D1CU" or "D1CU,VD"
    limit: { type: "string", default: "0" }, // max pages per site, 0 = no limit
    strategy: { type: "string", default: "" }, // overrides sites.json, e.g. "mobile"
    notify: { type: "string", default: "true" },
    config: { type: "string", default: "sites.json" },
    weekly: { type: "string", default: "auto" }, // auto = Mondays (Lagos) | true | false
    "max-retests": { type: "string", default: "" }, // overrides alerts.max_suspects
  },
});

const mode = args.mode as "daily" | "full" | "dry-run";
if (!["daily", "full", "dry-run"].includes(mode)) throw new Error(`Unknown mode: ${mode}`);
const notify = args.notify !== "false";
const limit = Math.max(0, parseInt(args.limit!, 10) || 0);
const config = loadConfig(args.config);
const wanted = args.site ? args.site.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean) : [];
const sites = wanted.length ? config.sites.filter((s) => wanted.includes(s.code)) : config.sites;
if (!sites.length) throw new Error(`No site matches "${args.site}". Codes: ${config.sites.map((s) => s.code).join(", ")}`);
const strategies = (args.strategy ? args.strategy.split(",") : config.strategies) as Strategy[];

const apiKey = process.env.PAGESPEED_API_KEY ?? "";
const webhook = process.env.LARK_WEBHOOK_URL ?? "";
if (mode !== "dry-run" && !apiKey) throw new Error("PAGESPEED_API_KEY is not set");

const started = new Date();
const runId = started.toISOString().slice(0, 16).replace("T", "_").replace(":", "");
const dayNumber = dayNumberUtc(started);
const runLink = process.env.GITHUB_RUN_ID
  ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
  : null;

const RUNS_DIR = "data/runs";
const rules: AlertRules = { ...DEFAULT_RULES, ...(config.alerts ?? {}) };
const recentFiles = runFiles(RUNS_DIR, started, 30, runId);
// Pages that looked worse in a recent run and wait for their recheck (rechecked ones first).
const watched = watchList(runFiles(RUNS_DIR, started, 3, runId));
const carryOver = [...watched.values()]
  .sort((a, b) => Number(!!b.retested) - Number(!!a.retested))
  .slice(0, rules.watch_max);

// 1. Page lists.
const plan: Array<Selected & { site: string }> = [];
const sitemapErrors: Record<string, string> = {};
for (const site of sites) {
  try {
    const all = applyExcludes(await fetchSitemapUrls(site.sitemap), site.exclude);
    let chosen = selectPages(all, {
      dayNumber,
      rotationDays: config.rotation_days,
      samplesPerTemplate: config.samples_per_template,
      templateMinPages: config.template_min_pages,
      mode: mode === "full" ? "full" : "daily",
    });
    if (limit) chosen = chosen.slice(0, limit);
    // Test pages (not in the sitemap) every day, and yesterday's watch list for its recheck.
    const have = new Set(chosen.map((c) => c.url));
    for (const url of site.test_urls ?? []) if (!have.has(url)) (have.add(url), chosen.push({ url, reason: "test-page" }));
    for (const r of carryOver) if (r.site === site.code && !have.has(r.url)) (have.add(r.url), chosen.push({ url: r.url, reason: "watch" }));
    const byReason = chosen.reduce<Record<string, number>>((a, c) => ((a[c.reason] = (a[c.reason] ?? 0) + 1), a), {});
    console.log(`${site.code}: ${all.length} pages in sitemap, ${chosen.length} chosen ${JSON.stringify(byReason)}`);
    plan.push(...chosen.map((c) => ({ ...c, site: site.code })));
  } catch (e) {
    sitemapErrors[site.code] = (e as Error).message.slice(0, 120);
    console.error(`${site.code}: sitemap error: ${sitemapErrors[site.code]}`);
  }
}
const totalTests = plan.length * strategies.length;
console.log(`Total: ${plan.length} pages x ${strategies.length} strategy = ${totalTests} tests, ` +
  `about ${Math.ceil(totalTests / config.rate_per_minute)} min at ${config.rate_per_minute}/min`);

if (mode === "dry-run") {
  if (notify && webhook) {
    const lines = [`SitePulse dry run (no tests): would test ${plan.length} pages today.`];
    for (const s of sites) {
      lines.push(sitemapErrors[s.code] ? `${s.code}: sitemap error (${sitemapErrors[s.code]})`
        : `${s.code}: ${plan.filter((p) => p.site === s.code).length} pages`);
    }
    await sendText(webhook, lines.join("\n"));
    console.log("Sent dry-run message to Lark.");
  }
  process.exit(Object.keys(sitemapErrors).length === sites.length ? 1 : 0);
}

// 2. Run the tests, a few at a time, never faster than the rate limit.
const limiter = new RateLimiter(config.rate_per_minute);
const rows: ResultRow[] = [];
const jobs = plan.flatMap((p) => strategies.map((strategy) => ({ ...p, strategy })));

function toRow(job: { site: string; url: string; reason: Selected["reason"]; strategy: Strategy }, r: Awaited<ReturnType<typeof runTest>>): ResultRow {
  return {
    run_id: runId,
    site: job.site,
    url: job.url,
    reason: job.reason,
    strategy: job.strategy,
    error: r.error,
    ...(r.summary ?? {}),
    pass: r.summary ? passes(r.summary, config.thresholds) : null,
  };
}

async function runPool<T>(items: T[], work: (item: T) => Promise<void>) {
  let next = 0;
  const workerFn = async () => {
    while (next < items.length) await work(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(config.concurrency, items.length) }, workerFn));
}

let done = 0;
await runPool(jobs, async (job) => {
  rows.push(toRow(job, await runTest(job.url, apiKey, job.strategy, limiter)));
  done++;
  if (done % 25 === 0 || done === jobs.length) console.log(`  ${done}/${jobs.length} tested`);
});

// 3. Compare each page with its normal range (its last few results). Anything clearly worse
//    is tested twice more and only counts if all three tests agree. Only-slower changes then
//    wait for the next-day recheck; the same change on many pages of a site alerts once.
const history = recentByPage(recentFiles, rules.history_size);
const lastSeen = latestAny(recentFiles);
const playbook = loadPlaybook("playbook.json");
const baselines = new Map<string, Baseline>();
const suspects: Array<{ index: number; first: Detection; jump: number }> = [];
rows.forEach((row, index) => {
  const base = buildBaseline(history.get(keyOf(row)), rules);
  if (!base) return;
  baselines.set(keyOf(row), base);
  const first = detect(row, base, config.thresholds, rules);
  if (first.kinds.length) suspects.push({ index, first, jump: (row.lab?.lcp_ms ?? 0) / (base.lab?.lcp_ms || 1) });
});

// The same change on many pages of one site: retest a few of them, alert once.
const REPRESENTATIVES = 3;
const groups = sharedGroups(
  suspects.map((x) => ({ index: x.index, site: rows[x.index].site, key: sharedKey(x.first, rows[x.index]) })),
  rules.sitewide_min,
);
const groupOf = new Map<number, SharedGroup>();
const notRetested = new Set<number>();
for (const g of groups) {
  // Pages from the watch list first, so they get their recheck.
  g.members.sort((a, b) =>
    Number(watched.has(keyOf(rows[b]))) - Number(watched.has(keyOf(rows[a]))) || rows[a].url.localeCompare(rows[b].url));
  g.members.forEach((m, i) => (groupOf.set(m, g), i >= REPRESENTATIVES && notRetested.add(m)));
}
// Group representatives first, then the biggest jumps, so the retest budget goes to the most likely real problems.
const candidates = suspects
  .filter((x) => !notRetested.has(x.index))
  .sort((x, y) => Number(groupOf.has(y.index)) - Number(groupOf.has(x.index)) || y.jump - x.jump);
const maxSuspects = Math.max(0, parseInt(args["max-retests"]!, 10) || config.alerts?.max_suspects || 30);
const toRetest = candidates.slice(0, maxSuspects);
console.log(`${baselines.size} pages have enough history to compare. ${suspects.length} look worse ` +
  `(${groups.length} sitewide ${groups.length === 1 ? "change" : "changes"}); re-testing ${toRetest.length} twice each.`);

let unconfirmed = candidates.length - toRetest.length;
let accepted = 0;
const confirmedList: Array<{ index: number; result: Detection; base: Baseline }> = [];
await runPool(toRetest, async ({ index }) => {
  const row = rows[index];
  const base = baselines.get(keyOf(row))!;
  const job = { ...row, strategy: row.strategy as Strategy };
  const extra: ResultRow[] = [];
  for (let i = 0; i < 2; i++) {
    const r = toRow(job, await runTest(row.url, apiKey, job.strategy, limiter));
    if (r.error || !r.lab) break; // a failed retest means we can't confirm
    extra.push(r);
    if (!detect(r, base, config.thresholds, rules).kinds.length) break; // already disproved
  }
  const tests = [row, ...extra];
  const best = tests.reduce((x, y) => ((y.lab?.lcp_ms ?? Infinity) < (x.lab?.lcp_ms ?? Infinity) ? y : x));
  const confirmed = extra.length === 2
    ? confirm(tests.map((r) => detect(r, base, config.thresholds, rules)), detect(best, base, config.thresholds, rules))
    : { kinds: [], changes: [], newHosts: [], metrics: [] };
  // Limitations already reviewed and accepted don't alert unless the page changed.
  const { detection: result, heldBack } = applyAccepted(playbook, best, confirmed);
  if (heldBack.length && !result.kinds.length) accepted++;
  // Save the fastest of the tests as today's result, so a fluke never becomes part of the baseline.
  rows[index] = { ...best, reason: row.reason, retested: true };
  if (result.kinds.length) confirmedList.push({ index, result, base });
  else if (!heldBack.length) unconfirmed++;
});

const alerts: Alert[] = [];
let watching = 0;
const toAlert = (index: number, result: Detection, base: Baseline, extra: Partial<Alert> = {}): Alert => {
  const row = rows[index];
  return {
    site: row.site,
    url: row.url,
    template: templateKey(row.url),
    kinds: result.kinds,
    changes: result.changes,
    causes: explainCauses(row, base, result),
    prevRunId: base.run_id,
    playbook: playbookLines(playbook, row, result),
    ...extra,
  };
};

// Sitewide: at least 2 of the retested pages must show the same change.
const handled = new Set<number>();
for (const g of groups) {
  const reps = confirmedList.filter((c) => groupOf.get(c.index) === g && sharedKey(c.result, rows[c.index]) === g.key);
  if (reps.length < 2) continue;
  reps.forEach((c) => handled.add(c.index));
  const { index, result, base } = reps[0];
  const seenBefore = g.members.some((m) => watched.has(keyOf(rows[m])));
  if (needsRecheck(result.kinds) && !seenBefore) {
    for (const m of g.members) rows[m] = { ...rows[m], watch: result.kinds };
    watching += g.members.length;
    continue;
  }
  for (const m of g.members) rows[m] = { ...rows[m], alert: result.kinds };
  alerts.push(toAlert(index, result, base, { pages: g.members.length, secondDay: seenBefore && needsRecheck(result.kinds) }));
}

// Single pages: only-slower changes wait for tomorrow's recheck unless they were already on the watch list.
for (const { index, result, base } of confirmedList) {
  if (handled.has(index)) continue;
  const seenBefore = watched.has(keyOf(rows[index]));
  if (needsRecheck(result.kinds) && !seenBefore) {
    rows[index] = { ...rows[index], watch: result.kinds };
    watching++;
    continue;
  }
  rows[index] = { ...rows[index], alert: result.kinds };
  alerts.push(toAlert(index, result, base, { secondDay: seenBefore && needsRecheck(result.kinds) }));
}

// Pages that worked before but now answer with an error (e.g. 404): broken, alert straight away.
rows.forEach((row, index) => {
  const status = errorStatus(row.error);
  const base = baselines.get(keyOf(row)) ?? buildBaseline(history.get(keyOf(row)), rules);
  const prev = lastSeen.get(keyOf(row));
  if (!status || !base || (prev && errorStatus(prev.error))) return;
  rows[index] = { ...row, alert: ["broken"] };
  alerts.push({
    site: row.site,
    url: row.url,
    template: templateKey(row.url),
    kinds: ["broken"],
    changes: [`Google could not load the page: the server answered with error ${status}` +
      (row.reason === "test-page" ? "" : ", but it is still in the sitemap")],
    causes: ["The page was removed or its address changed; remove it from the sitemap or add a redirect"],
    prevRunId: base.run_id,
    playbook: [],
  });
});
alerts.sort((a, b) => a.site.localeCompare(b.site) || a.url.localeCompare(b.url));
console.log(`${alerts.length} alerts, ${watching} pages on the watch list for tomorrow, ${unconfirmed} not confirmed, ` +
  `${accepted} held back as accepted limitations.`);

// AI draft fixes for the first few alerts (OpenAI or Claude, whichever key is set; skipped with neither).
const ai = chooseAi(config.ai);
for (const a of ai ? alerts.slice(0, config.ai?.max_alerts ?? 5) : []) {
  const row = rows.find((r) => r.url === a.url && !r.error);
  if (!row) continue;
  const draft = await draftFix(a, row, ai);
  if (draft) (a.draft = draft), (a.draftBy = PROVIDER_NAMES[ai!.provider]);
}

// 4. Save results (committed back to the repo by the workflow).
mkdirSync(RUNS_DIR, { recursive: true });
rows.sort((a, b) => a.site.localeCompare(b.site) || a.url.localeCompare(b.url));
writeFileSync(`${RUNS_DIR}/${runId}.jsonl`, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");

const lagosDate = (d: Date, opts: Intl.DateTimeFormatOptions) => d.toLocaleDateString("en-GB", { ...opts, timeZone: "Africa/Lagos" });
const dateLabel = lagosDate(started, { day: "numeric", month: "short", year: "numeric" });
const runIdDate = (id: string) => {
  const d = new Date(`${id.slice(0, 10)}T${id.slice(11, 13)}:${id.slice(13, 15)}:00Z`);
  return Number.isNaN(d.getTime()) ? id : lagosDate(d, { day: "numeric", month: "short" });
};
const runDates = Object.fromEntries(alerts.map((a) => [a.prevRunId, runIdDate(a.prevRunId)]));

const minutes = Math.max(1, Math.round((Date.now() - started.getTime()) / 60_000));
const messageInput = {
  dateLabel,
  strategy: strategies.join("+"),
  minutes,
  rows,
  siteCodes: sites.map((s) => s.code),
  sitemapErrors,
  runLink,
  dashboardUrl: config.dashboard_url ?? null,
  thresholds: config.thresholds,
  alertCount: alerts.reduce((n, a) => n + (a.pages ?? 1), 0),
  watching,
  unconfirmed,
  accepted,
  monthMinutes: await minutesThisMonth(started, process.env.GITHUB_RUN_ID, Date.now() - started.getTime()),
};
const message = buildMessage(messageInput);
const alertMessage = buildAlertMessage(alerts, dateLabel, runDates);
const isMondayInLagos = lagosDate(started, { weekday: "long" }) === "Monday";
const sendWeekly = args.weekly === "true" || (args.weekly === "auto" && isMondayInLagos && !limit && !wanted.length);
const weeklyMessage = sendWeekly
  ? buildWeekly(
      latestIncludingErrors(runFiles(RUNS_DIR, started, 7, runId), rows),
      `week to ${lagosDate(started, { day: "numeric", month: "short", year: "numeric" })}`,
    )
  : null;

const report = [message, alertMessage, weeklyMessage].filter(Boolean).join("\n\n----\n\n");
writeFileSync(`${RUNS_DIR}/${runId}-summary.txt`, report + "\n");
console.log("\n" + report);

// 5. Tell Lark: the summary, then alerts (if any), then the weekly list (Mondays).
if (notify && webhook) {
  await sendCard(webhook, summaryCard(messageInput), message);
  if (alertMessage) await sendCard(webhook, alertCard(alerts, dateLabel, runDates), alertMessage);
  if (weeklyMessage) await sendText(webhook, weeklyMessage);
  console.log(`Sent ${1 + (alertMessage ? 1 : 0) + (weeklyMessage ? 1 : 0)} message(s) to Lark.`);
}
const failed = rows.filter((r) => r.error).length;
if (rows.length && failed === rows.length) {
  console.error("Every test failed. Check the API key and quota.");
  process.exit(1);
}
