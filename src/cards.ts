// Lark message cards: the daily summary and the alerts laid out with a coloured header,
// bold labels and one short line per point, so the key facts and the draft fix stand out.
// The plain-text versions (report.ts, alerts.ts) are still saved and are sent instead
// if Lark refuses a card.

import type { Alert } from "./alerts.ts";
import { siteStats, type MessageInput } from "./report.ts";

export type Card = Record<string, unknown>;

const md = (content: string) => ({ tag: "div", text: { tag: "lark_md", content } });
const note = (content: string) => ({ tag: "note", elements: [{ tag: "lark_md", content }] });
const hr = { tag: "hr" };
const secs = (v: number | null | undefined) => (typeof v === "number" ? `${(v / 1000).toFixed(1)} s` : "n/a");
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Lark card markdown reads some characters as formatting or tags; send page text as literal characters. */
export function esc(s: string): string {
  return s.replace(/[<>*~\[\]]/g, (c) => `&#${c.charCodeAt(0)};`);
}

function shortPath(url: string): string {
  const p = new URL(url).pathname;
  return p.length > 60 ? p.slice(0, 57) + "..." : p;
}

function card(title: string, template: string, elements: unknown[]): Card {
  return {
    config: { wide_screen_mode: true },
    header: { title: { tag: "plain_text", content: title }, template },
    elements,
  };
}

/** Split an AI draft ("Why: … | Fix: … | Check: …") into its labelled parts. */
export function parseDraft(text: string): Array<{ label: string; text: string }> {
  const parts = text.split(/\s*\|\s*/).map((p) => p.trim()).filter(Boolean);
  const out: Array<{ label: string; text: string }> = [];
  for (const p of parts) {
    const m = /^(Why|Fix|Check)\s*:\s*(.*)$/i.exec(p);
    if (m) out.push({ label: m[1][0].toUpperCase() + m[1].slice(1).toLowerCase(), text: m[2] });
    else if (out.length) out.at(-1)!.text += ` ${p}`;
    else out.push({ label: "", text: p });
  }
  return out;
}

/** Sort the playbook lines into the past fix, its watch-out, what not to retry, and known issues. */
function playbookParts(lines: string[] = []) {
  const take = (prefix: string) => lines.filter((l) => l.startsWith(prefix)).map((l) => l.slice(prefix.length).trim());
  return {
    fix: take("Similar past fix:"),
    careful: [...take("Watch out:"), ...lines.filter((l) => l.startsWith("Careful on ")).map((l) => l.replace(/^Careful on \w+:\s*/, ""))],
    avoid: take("Don't retry:"),
    known: take("Known issue:"),
  };
}

/** The alert card: one block per page (or per template / sitewide group). */
export function alertCard(alerts: Alert[], dateLabel: string, runDates: Record<string, string>, max = 10): Card | null {
  if (!alerts.length) return null;
  const groups = new Map<string, Alert[]>();
  for (const a of alerts) {
    const k = a.pages ? `${a.site} sitewide ${a.url}` : `${a.site} ${a.template}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(a);
  }
  const total = alerts.reduce((n, a) => n + (a.pages ?? 1), 0);
  const broken = alerts.some((a) => a.kinds.includes("broken"));
  const elements: unknown[] = [note(`${dateLabel} · every change confirmed by 3 tests`)];
  let n = 0;
  for (const [, items] of groups) {
    if (n >= max) break;
    n++;
    const a = items[0];
    const path = esc(new URL(a.url).pathname);
    elements.push(hr);
    const title = a.pages
      ? `**${n}. ${a.site} sitewide: ${a.pages} pages** (e.g. ${path})`
      : items.length > 1
        ? `**${n}. ${a.site} template ${esc(a.template)}: ${items.length} pages** (e.g. ${path})`
        : `**${n}. ${a.site} ${path}**`;
    const pb = playbookParts(a.playbook);
    const lines = [title];
    lines.push(`**What changed:** ${a.changes.map(esc).join("\n")}`);
    if (a.pages) lines.push("**Where to look:** something shared by these pages (header, footer, banner or pop-up)");
    if (a.causes.length) lines.push(`**Likely cause:** ${a.causes.map(esc).join("\n")}`);
    // In the card, the past fix keeps its name and what worked; its result stays in the text version.
    lines.push(`**Past fix:** ${pb.fix.length ? esc(pb.fix[0].replace(/\s*Result:.*$/, "")) : "none in the playbook yet"}`);
    if (pb.careful.length) lines.push(`**Careful:** ${esc(pb.careful[0])}`);
    if (pb.avoid.length) lines.push(`**Don't retry:** ${esc(pb.avoid[0])}`);
    elements.push(md(lines.join("\n")));
    if (a.draft) {
      const parts = parseDraft(a.draft);
      elements.push(md([
        `**Draft fix (${esc(a.draftBy ?? "AI")}, check before using)**`,
        ...parts.map((p) => (p.label ? `• **${p.label}:** ${esc(p.text)}` : `• ${esc(p.text)}`)),
      ].join("\n")));
    }
    const small = [
      ...(a.secondDay ? ["Also worse in yesterday's run"] : []),
      ...pb.known.map((k) => `Known issue: ${k}`),
      `Compared with its usual result (tests up to ${runDates[a.prevRunId] ?? a.prevRunId})`,
    ];
    elements.push(note(esc(small.join(" · "))));
  }
  if (groups.size > max) elements.push(note(`+${groups.size - max} more in today's results file`));
  return card(`SitePulse alert · ${plural(total, "page", "pages")} got worse`, broken ? "red" : "orange", elements);
}

/** The daily summary card: the headline numbers first, then one line per site. */
export function summaryCard(m: MessageInput): Card {
  const stats = m.siteCodes.map((s) => siteStats(m.rows, s));
  const tested = stats.reduce((a, s) => a + s.tested, 0);
  const errors = stats.reduce((a, s) => a + s.errors, 0);
  const head: string[] = [
    `**Tested:** ${plural(tested, "page", "pages")} on ${plural(m.siteCodes.length, "site", "sites")} in ${m.minutes} min` +
      (errors ? ` (${errors} could not be tested)` : ""),
  ];
  if (m.alertCount !== undefined) {
    head.push(m.alertCount
      ? `**Alerts:** ⚠ ${plural(m.alertCount, "page got", "pages got")} worse (see the alert card)`
      : `**Alerts:** none` + (m.unconfirmed ? ` (${m.unconfirmed} looked worse at first; the retests were fine)` : ""));
  }
  if (m.watching) head.push(`**Watching:** ${plural(m.watching, "page", "pages")} that looked slower today, rechecked tomorrow`);
  if (m.accepted) head.push(`**Held back:** ${plural(m.accepted, "page", "pages")} worse only on accepted limitations`);
  const elements: unknown[] = [md(head.join("\n")), hr];
  const siteLines = stats.map((s) =>
    m.sitemapErrors[s.site]
      ? `**${s.site}** sitemap could not be read`
      : `**${s.site}** ${s.tested} tested · ${s.pass_rate === null ? "pass rate n/a" : `${s.pass_rate}% pass`} · score ${s.median_score ?? "n/a"} · LCP ${secs(s.median_lcp_ms)}` +
        (s.errors ? ` · ${plural(s.errors, "error", "errors")}` : ""));
  elements.push(md(siteLines.join("\n")));
  const measured = m.rows.filter((r) => !r.error && typeof r.lab?.lcp_ms === "number" && r.lab.lcp_ms <= 60_000);
  const slowest = [...measured].sort((a, b) => b.lab!.lcp_ms! - a.lab!.lcp_ms!).slice(0, 5);
  if (slowest.length) {
    elements.push(hr);
    elements.push(md(["**Slowest pages** (time until main content shows)",
      ...slowest.map((r, i) => `${i + 1}. ${r.site} ${esc(shortPath(r.url))}: ${secs(r.lab!.lcp_ms)}`)].join("\n")));
  }
  const odd = m.rows.filter((r) => !r.error && typeof r.lab?.lcp_ms === "number" && r.lab.lcp_ms > 60_000);
  const failed = m.rows.filter((r) => r.error);
  if (odd.length || failed.length) {
    elements.push(hr);
    const extra: string[] = [];
    if (odd.length) extra.push(`**Needs a look:** ${odd.slice(0, 3).map((r) => `${r.site} ${esc(shortPath(r.url))}`).join(", ")}${odd.length > 3 ? ", ..." : ""} (over 60 s, usually a late pop-up)`);
    if (failed.length) extra.push(`**Could not be tested:** ${failed.slice(0, 3).map((r) => `${r.site} ${esc(shortPath(r.url))}`).join(", ")}${failed.length > 3 ? ` (+${failed.length - 3} more)` : ""}`);
    elements.push(md(extra.join("\n")));
  }
  const foot = [`Pass = LCP ≤ ${m.thresholds.lcp_ms / 1000} s, CLS ≤ ${m.thresholds.cls}, TBT ≤ ${m.thresholds.tbt_ms} ms`];
  if (typeof m.monthMinutes === "number") foot.push(`GitHub minutes this month: about ${m.monthMinutes} of 2,000 free`);
  elements.push(note(foot.join(" · ")));
  const buttons: unknown[] = [];
  if (m.dashboardUrl) buttons.push({ tag: "button", text: { tag: "plain_text", content: "View all pages" }, url: m.dashboardUrl, type: "primary" });
  if (m.runLink) buttons.push({ tag: "button", text: { tag: "plain_text", content: "Open the run on GitHub" }, url: m.runLink, type: "default" });
  if (buttons.length) elements.push({ tag: "action", actions: buttons });
  return card(`SitePulse daily check · ${m.dateLabel}`, m.alertCount ? "orange" : "blue", elements);
}
