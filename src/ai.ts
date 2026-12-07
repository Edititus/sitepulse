// Draft fix: ask Claude for a short diagnosis and a draft fix for a confirmed alert.
//
// Plain English: SitePulse already knows what got worse, the likely cause and the
// closest past fix from the playbook. Claude turns that into a short explanation and
// a concrete draft change (for example the exact preload line) for a person to
// review. Nothing is applied to any website. Only public page information is sent.
// Without ANTHROPIC_API_KEY this step is skipped.

import type { Alert } from "./alerts.ts";
import type { ResultRow } from "./report.ts";

type Fetch = typeof fetch;

const ENDPOINT = "https://api.anthropic.com/v1/messages";
// The version in the current docs first, then the long-standing one if that is refused.
const API_VERSIONS = ["2026-10-21", "2023-06-01"];
export const DEFAULT_MODEL = "claude-sonnet-5-5";

/** The facts sent to Claude: what changed, the likely causes, the playbook lines and page details. */
export function buildPrompt(alert: Alert, row: ResultRow): string {
  const h = row.hints;
  const facts = {
    page: alert.url,
    pages_affected: alert.pages ?? 1,
    what_changed: alert.changes,
    likely_causes: alert.causes,
    playbook: alert.playbook ?? [],
    lab: row.lab,
    main_element: h?.lcp_element ?? null,
    main_element_timing_ms: h?.lcp_breakdown ?? {},
    render_blocking: h?.render_blocking ?? [],
    heaviest_third_parties: h?.third_parties ?? [],
    layout_shift: h?.layout_shift ?? null,
    new_script_sources: alert.kinds.includes("new-script") ? alert.changes.filter((c) => c.startsWith("New")) : [],
  };
  return [
    "You help a web developer at GoElite fix a performance problem on a HubSpot CMS website.",
    "Below are the facts from Google's PageSpeed lab test (simulated slow phone) and the team's playbook of fixes that worked before.",
    "Reply in plain English, at most 90 words, in exactly this shape:",
    "Why: <one sentence on the most likely cause>",
    "Fix: <one concrete change; include the exact code or HubSpot setting when you can, e.g. a <link rel=\"preload\"> line for Settings > Advanced > Head HTML>",
    "Check: <how to confirm it worked>",
    "Prefer the playbook's past fix when it matches. Never suggest removing marketing trackers. If the facts are not enough, say what to look at instead.",
    "",
    JSON.stringify(facts, null, 1),
  ].join("\n");
}

/** One draft fix, or null if the key is missing or the call fails (alerts still go out without it). */
export async function draftFix(
  alert: Alert,
  row: ResultRow,
  { apiKey = process.env.ANTHROPIC_API_KEY ?? "", model = DEFAULT_MODEL, fetcher = fetch as Fetch, timeoutMs = 60_000 } = {},
): Promise<string | null> {
  if (!apiKey) return null;
  try {
    let res: Response | null = null;
    for (const version of API_VERSIONS) {
      res = await fetcher(ENDPOINT, {
        method: "POST",
        headers: { "x-api-key": apiKey, "anthropic-version": version, "content-type": "application/json" },
        body: JSON.stringify({ model, max_tokens: 400, messages: [{ role: "user", content: buildPrompt(alert, row) }] }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status !== 400) break;
    }
    if (!res || !res.ok) {
      console.error(`Draft fix skipped: Claude API answered HTTP ${res?.status}`);
      return null;
    }
    const body: any = await res.json();
    const text = (body?.content ?? []).filter((c: any) => c?.type === "text").map((c: any) => c.text).join(" ").trim();
    return text ? text.replace(/\s*\n+\s*/g, " | ").slice(0, 700) : null;
  } catch (e) {
    console.error(`Draft fix skipped: ${(e as Error)?.name || "error"}`);
    return null;
  }
}
