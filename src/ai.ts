// Draft fix: ask an AI model for a short diagnosis and a draft fix for a confirmed alert.
//
// Plain English: SitePulse already knows what got worse, the likely cause and the
// closest past fix from the playbook. The AI turns that into a short explanation and
// a concrete draft change (for example the exact preload line) for a person to
// review. Nothing is applied to any website. Only public page information is sent.
// Works with OpenAI (OPENAI_API_KEY) or Claude (ANTHROPIC_API_KEY), whichever key is
// set; with neither, this step is skipped.

import type { Alert } from "./alerts.ts";
import type { ResultRow } from "./report.ts";

type Fetch = typeof fetch;

export type Provider = "openai" | "anthropic";

const OPENAI_ENDPOINT = "https://api.openai.com/v1/responses";
const ANTHROPIC_ENDPOINT = "https://api.anthropic.com/v1/messages";
// The version in the current docs first, then the long-standing one if that is refused.
const ANTHROPIC_VERSIONS = ["2026-10-21", "2023-06-01"];
export const DEFAULT_MODELS: Record<Provider, string> = { openai: "gpt-6.2-sol", anthropic: "claude-sonnet-5-5" };
export const PROVIDER_NAMES: Record<Provider, string> = { openai: "OpenAI", anthropic: "Claude" };

export interface AiChoice {
  provider: Provider;
  apiKey: string;
  model: string;
}

/**
 * Which AI to use: the one named in sites.json ("openai" or "anthropic"), else
 * whichever key is set (OpenAI first). Null when no usable key is set.
 */
export function chooseAi(
  settings: { provider?: string; openai_model?: string; anthropic_model?: string } = {},
  env: Record<string, string | undefined> = process.env,
): AiChoice | null {
  const keys: Record<Provider, string> = { openai: env.OPENAI_API_KEY ?? "", anthropic: env.ANTHROPIC_API_KEY ?? "" };
  const order: Provider[] = settings.provider === "anthropic" ? ["anthropic"] : settings.provider === "openai" ? ["openai"] : ["openai", "anthropic"];
  const provider = order.find((p) => keys[p]);
  if (!provider) return null;
  const model = (provider === "openai" ? settings.openai_model : settings.anthropic_model) || DEFAULT_MODELS[provider];
  return { provider, apiKey: keys[provider], model };
}

/** The facts sent to the AI: what changed, the likely causes, the playbook lines and page details. */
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

/** The text of an OpenAI Responses API answer. */
export function openaiText(body: any): string {
  if (typeof body?.output_text === "string") return body.output_text;
  return (body?.output ?? [])
    .flatMap((o: any) => (Array.isArray(o?.content) ? o.content : []))
    .filter((c: any) => c?.type === "output_text" && typeof c.text === "string")
    .map((c: any) => c.text)
    .join(" ");
}

/** The text of a Claude Messages API answer. */
export function anthropicText(body: any): string {
  return (body?.content ?? []).filter((c: any) => c?.type === "text").map((c: any) => c.text).join(" ");
}

async function callOpenai(prompt: string, ai: AiChoice, fetcher: Fetch, timeoutMs: number): Promise<Response> {
  const send = (body: object) =>
    fetcher(OPENAI_ENDPOINT, {
      method: "POST",
      headers: { Authorization: `Bearer ${ai.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  const res = await send({ model: ai.model, input: prompt, max_output_tokens: 600 });
  // If the token limit field is refused, try once without it.
  return res.status === 400 ? send({ model: ai.model, input: prompt }) : res;
}

async function callAnthropic(prompt: string, ai: AiChoice, fetcher: Fetch, timeoutMs: number): Promise<Response> {
  let res: Response | null = null;
  for (const version of ANTHROPIC_VERSIONS) {
    res = await fetcher(ANTHROPIC_ENDPOINT, {
      method: "POST",
      headers: { "x-api-key": ai.apiKey, "anthropic-version": version, "content-type": "application/json" },
      body: JSON.stringify({ model: ai.model, max_tokens: 400, messages: [{ role: "user", content: prompt }] }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status !== 400) break;
  }
  return res!;
}

/** One draft fix, or null if no AI is set up or the call fails (alerts still go out without it). */
export async function draftFix(
  alert: Alert,
  row: ResultRow,
  ai: AiChoice | null,
  { fetcher = fetch as Fetch, timeoutMs = 60_000 } = {},
): Promise<string | null> {
  if (!ai) return null;
  const name = PROVIDER_NAMES[ai.provider];
  try {
    const prompt = buildPrompt(alert, row);
    const res = ai.provider === "openai"
      ? await callOpenai(prompt, ai, fetcher, timeoutMs)
      : await callAnthropic(prompt, ai, fetcher, timeoutMs);
    if (!res.ok) {
      console.error(`Draft fix skipped: ${name} API answered HTTP ${res.status}`);
      return null;
    }
    const body: any = await res.json();
    const text = (ai.provider === "openai" ? openaiText(body) : anthropicText(body)).trim();
    return text ? text.replace(/\s*\n+\s*/g, " | ").slice(0, 700) : null;
  } catch (e) {
    console.error(`Draft fix skipped: ${(e as Error)?.name || "error"}`);
    return null;
  }
}
