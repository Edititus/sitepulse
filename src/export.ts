// Builds the dashboard tables from every saved run: each page's latest result and its full history.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export interface HistoryRow {
  date: string;
  site: string;
  page: string;
  url: string;
  score: number | null;
  lcp_s: number | null;
  cls: number | null;
  tbt_ms: number | null;
  pass: "yes" | "no" | "";
  status: string;
}

const HISTORY_COLS = ["date", "site", "page", "score", "lcp_s", "cls", "tbt_ms", "pass", "status"] as const;
const LATEST_COLS = [...HISTORY_COLS, "url", "tests", "current"] as const;

/** Plain-words reason for a failed test. */
export function failReason(error: string): string {
  if (/NO_FCP/.test(error)) return "Page shows nothing to Google";
  if (/blocked|security/i.test(error)) return "Blocked by site firewall";
  const code = error.match(/status code:?\s*(\d{3})/i);
  return code ? `Error ${code[1]}` : "Test failed";
}

/** One row per page per run, from one run file's lines. Later lines for the same page win. */
export function historyRows(date: string, lines: string[], skipPaths: string[] = []): HistoryRow[] {
  const byUrl = new Map<string, HistoryRow>();
  for (const line of lines) {
    if (!line.trim()) continue;
    let r: any;
    try { r = JSON.parse(line); } catch { continue; }
    if (!r?.url || !r.site) continue;
    const page = new URL(r.url).pathname || "/";
    if (skipPaths.includes(page)) continue;
    const lab = r.lab ?? {};
    const ok = !r.error;
    byUrl.set(r.url, {
      date, site: r.site, page, url: r.url,
      score: ok && typeof r.score === "number" ? r.score : null,
      lcp_s: ok && typeof lab.lcp_ms === "number" ? Math.round(lab.lcp_ms / 100) / 10 : null,
      cls: ok && typeof lab.cls === "number" ? lab.cls : null,
      tbt_ms: ok && typeof lab.tbt_ms === "number" ? Math.round(lab.tbt_ms) : null,
      pass: !ok || r.pass == null ? "" : r.pass ? "yes" : "no",
      status: ok ? (r.alert?.length ? "alert" : r.watch?.length ? "watching" : "ok") : failReason(String(r.error)),
    });
  }
  return [...byUrl.values()];
}

/** Each page's most recent row, with its number of tests and whether it was tested in the last 14 days. */
export function latestRows(history: HistoryRow[]) {
  const sorted = [...history].sort((a, b) => a.date.localeCompare(b.date));
  const last = new Map<string, HistoryRow>();
  const count = new Map<string, number>();
  for (const r of sorted) {
    last.set(r.url, r);
    count.set(r.url, (count.get(r.url) ?? 0) + 1);
  }
  const newest = sorted.length ? sorted[sorted.length - 1].date : "";
  const cutoff = newest ? new Date(Date.parse(newest + "T00:00:00Z") - 14 * 86_400_000).toISOString().slice(0, 10) : "";
  return [...last.values()].map((r) => ({ ...r, tests: count.get(r.url) ?? 1, current: r.date >= cutoff ? "yes" : "no" }));
}

export function toCsv(rows: Record<string, unknown>[], cols: readonly string[]): string {
  const cell = (v: unknown) => {
    const s = v == null ? "" : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [cols.join(","), ...rows.map((r) => cols.map((c) => cell(r[c])).join(","))].join("\n") + "\n";
}

export function exportDashboard(runsDir = "data/runs", outDir = "data/dashboard", skipPaths: string[] = []) {
  // One row per page per day: when a day has several runs, the later run wins.
  const files = readdirSync(runsDir).filter((f) => /^\d{4}-\d{2}-\d{2}_\d{4}\.jsonl$/.test(f)).sort();
  const byKey = new Map<string, HistoryRow>();
  for (const f of files) {
    for (const r of historyRows(f.slice(0, 10), readFileSync(join(runsDir, f), "utf8").split("\n"), skipPaths)) {
      byKey.set(`${r.date}|${r.url}`, r);
    }
  }
  const history = [...byKey.values()];
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "history.csv"), toCsv(history as any, HISTORY_COLS));
  const latest = latestRows(history);
  writeFileSync(join(outDir, "latest.csv"), toCsv(latest as any, LATEST_COLS));
  return { runs: files.length, history: history.length, pages: latest.length };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const config = JSON.parse(readFileSync("sites.json", "utf8"));
  const skip = (config.sites ?? []).flatMap((s: any) => (s.test_urls ?? []).map((u: string) => new URL(u).pathname));
  const out = exportDashboard("data/runs", "data/dashboard", skip);
  console.log(`Dashboard tables: ${out.pages} pages, ${out.history} results from ${out.runs} runs.`);
}
