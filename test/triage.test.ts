import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildAlertMessage, buildBaseline, detect, explainCauses, type Alert, type Detection } from "../src/alerts.ts";
import { errorStatus, looksBroken, summarize } from "../src/psi.ts";
import { latestAny, needsRecheck, sharedGroups, sharedKey, watchList } from "../src/triage.ts";
import { buildPrompt, chooseAi, draftFix, openaiText } from "../src/ai.ts";
import { buildMessage, type ResultRow } from "../src/report.ts";

const t = { lcp_ms: 2500, cls: 0.1, tbt_ms: 200, inp_ms: 200 };

function row(over: Partial<ResultRow> & { lcp?: number; cls?: number; label?: string; selector?: string } = {}): ResultRow {
  const { lcp = 4000, cls = 0.02, label = "Hero", selector = "div.hero > img", ...rest } = over;
  return {
    run_id: "2026-12-01_0417", site: "DOG", url: "https://cptdog.com/opt", reason: "rotation", strategy: "mobile", error: null,
    score: 50, pass: false,
    lab: { lcp_ms: lcp, cls, tbt_ms: 300, fcp_ms: 1000, si_ms: 3000, bytes: 1_000_000 },
    hints: { lcp_element: { label, selector, snippet: "<img>" }, lcp_breakdown: {}, render_blocking: [], third_parties: [] },
    ...rest,
  } as ResultRow;
}
const D = (over: Partial<Detection>): Detection => ({ kinds: [], changes: [], newHosts: [], metrics: [], ...over });

test("only-slower changes wait for the next-day recheck; new scripts and broken pages don't", () => {
  assert.equal(needsRecheck(["slower"]), true);
  assert.equal(needsRecheck(["slower", "now-failing"]), true);
  assert.equal(needsRecheck(["new-script"]), false);
  assert.equal(needsRecheck(["slower", "new-script"]), false);
  assert.equal(needsRecheck(["broken"]), false);
  assert.equal(needsRecheck([]), false);
});

test("watch-list results are left out of the baseline", () => {
  const b = buildBaseline([row({ lcp: 4000 }), row({ lcp: 4200 }), row({ lcp: 12000, watch: ["slower"] })])!;
  assert.equal(b.range.lcp_ms, 4200, "yesterday's suspect result doesn't widen the normal range");
  assert.equal(b.samples, 2);
});

test("the same layout jump or the same new scripts on many pages share one key", () => {
  assert.equal(sharedKey(D({ kinds: ["slower"], metrics: ["cls"] }), row({ cls: 0.154 })), "cls 0.154");
  assert.equal(sharedKey(D({ kinds: ["new-script"], newHosts: ["b.com", "a.com"] }), row()), "new a.com,b.com");
  assert.equal(sharedKey(D({ kinds: ["slower"], metrics: ["lcp"] }), row()), null, "slower main content differs page to page");
  assert.equal(sharedKey(D({ kinds: ["broken"] }), row()), null);
  const items = [1, 2, 3, 4, 5].map((i) => ({ index: i, site: "DOG", key: "cls 0.154" }))
    .concat([{ index: 6, site: "ORG", key: "cls 0.154" }, { index: 7, site: "DOG", key: null as any }]);
  const groups = sharedGroups(items, 5);
  assert.equal(groups.length, 1);
  assert.deepEqual([groups[0].site, groups[0].members.length], ["DOG", 5]);
});

test("watch list and latest results come from recent run files", () => {
  const dir = mkdtempSync(join(tmpdir(), "sp-"));
  const a = join(dir, "2026-12-01_0417.jsonl");
  const b = join(dir, "2026-12-02_0417.jsonl");
  writeFileSync(a, [row({ url: "https://x/1", watch: ["slower"] }), row({ url: "https://x/2", watch: ["slower"] })].map((r) => JSON.stringify(r)).join("\n"));
  writeFileSync(b, [row({ url: "https://x/2" }), { ...row({ url: "https://x/3" }), error: "HTTP 400 (Status code: 404)", lab: undefined }].map((r) => JSON.stringify(r)).join("\n"));
  const w = watchList([a, b]);
  assert.deepEqual([...w.values()].map((r) => r.url), ["https://x/1"], "a page rechecked since is off the list");
  assert.equal(latestAny([a, b]).get("mobile https://x/3")?.error?.includes("404"), true);
});

test("broken pages: 'not found' shown in place of the page, or an error status", () => {
  assert.equal(looksBroken(row({ label: "404", selector: "main > section.cpt404 > p.cpt404__number" })), true);
  assert.equal(looksBroken(row({ label: "Page not found", selector: "h1" })), true);
  assert.equal(looksBroken(row({ label: "Top 404 tips? no", selector: "h1" })), true, "a bare 404 in the main text is treated as broken");
  assert.equal(looksBroken(row({ label: "OPT guide", selector: "h1" })), false);
  assert.equal(errorStatus("HTTP 400: Lighthouse returned error: ERRORED_DOCUMENT_REQUEST. ... (Status code: 404)"), 404);
  assert.equal(errorStatus("HTTP 400: Lighthouse returned error: NO_FCP."), null);
  assert.equal(errorStatus(null), null);

  const b = buildBaseline([row(), row()]);
  const d = detect(row({ label: "404", selector: "section.cpt404 > p", cls: 0.154 }), b, t);
  assert.deepEqual(d.kinds, ["broken"], "reported as broken, not as layout jumping");
  assert.match(d.changes[0], /not found/);
  assert.deepEqual(detect(row({ label: "404", selector: "section.cpt404 > p" }), buildBaseline([row({ label: "404" }), row({ label: "404" })]), t).kinds, [],
    "already broken before: no new alert");
});

test("layout jumps name the element that moves (real Lighthouse 13 report)", () => {
  const lhr = JSON.parse(readFileSync("test/fixtures/layout-shift.json", "utf8"));
  const s = summarize({ lighthouseResult: lhr });
  assert.equal(s.hints.layout_shift?.selector, "body > p.lead");
  assert.ok((s.hints.layout_shift?.score ?? 0) > 0.04);
  const now = { ...row({ cls: 0.154 }), hints: { ...row().hints!, layout_shift: s.hints.layout_shift } } as ResultRow;
  const causes = explainCauses(now, row(), D({ kinds: ["slower"], metrics: ["cls"] }));
  assert.match(causes[0], /Element that moves the most: "Some paragraph/);
});

test("alert message: sitewide line, second-day note and draft fix", () => {
  const a: Alert = {
    site: "DOG", url: "https://cptdog.com/opt", template: "/opt", kinds: ["slower"],
    changes: ["Layout jumping (CLS): usually 0.012, never above 0.03 in its last 5 tests, now 0.154"],
    causes: [], prevRunId: "2026-12-01_0417", pages: 68, secondDay: true, draft: "Why: x | Fix: y | Check: z", draftBy: "OpenAI",
  };
  const msg = buildAlertMessage([a], "6 Dec 2026", {})!;
  assert.match(msg, /^SitePulse alert: 68 pages got worse/);
  assert.match(msg, /DOG sitewide: the same change on 68 pages \(e\.g\. \/opt\)/);
  assert.match(msg, /not a one-day blip/);
  assert.match(msg, /Draft fix \(written by OpenAI, check before using\): Why: x/);
});

test("summary mentions the watch list", () => {
  const msg = buildMessage({
    dateLabel: "6 Dec 2026", strategy: "mobile", minutes: 50, rows: [row()], siteCodes: ["DOG"], sitemapErrors: {},
    runLink: null, thresholds: t, alertCount: 0, watching: 3,
  });
  assert.match(msg, /No alerts today\./);
  assert.match(msg, /Watching 3 pages that looked slower today/);
});

test("AI choice: whichever key is set, OpenAI first, or the one named", () => {
  assert.equal(chooseAi({}, {}), null, "no key: step skipped");
  assert.deepEqual(chooseAi({}, { OPENAI_API_KEY: "o" }), { provider: "openai", apiKey: "o", model: "gpt-6.2-sol" });
  assert.equal(chooseAi({}, { ANTHROPIC_API_KEY: "a" })?.provider, "anthropic");
  assert.equal(chooseAi({}, { OPENAI_API_KEY: "o", ANTHROPIC_API_KEY: "a" })?.provider, "openai");
  assert.equal(chooseAi({ provider: "anthropic" }, { OPENAI_API_KEY: "o", ANTHROPIC_API_KEY: "a" })?.provider, "anthropic");
  assert.equal(chooseAi({ provider: "anthropic" }, { OPENAI_API_KEY: "o" }), null, "named provider without its key: skipped");
  assert.equal(chooseAi({ openai_model: "m" }, { OPENAI_API_KEY: "o" })?.model, "m");
});

test("draft fix: skipped without a key, sends only page facts, survives errors", async () => {
  const a: Alert = { site: "DOG", url: "https://cptdog.com/opt", template: "/opt", kinds: ["slower"], changes: ["Main content shows: usually 4.0 s"], causes: ["late image"], prevRunId: "x", playbook: ["Similar past fix: preload"] };
  assert.equal(await draftFix(a, row(), null), null);
  const prompt = buildPrompt(a, row());
  assert.match(prompt, /Similar past fix: preload/);
  assert.match(prompt, /Never suggest removing marketing trackers/);

  // OpenAI (Responses API)
  const oc: any[] = [];
  const openaiOk = (async (u: string, init: any) => {
    oc.push({ url: u, headers: init.headers, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Why: a\nFix: b\nCheck: c" }] }] }), { status: 200 });
  }) as typeof fetch;
  const openai = { provider: "openai" as const, apiKey: "ok", model: "m1" };
  assert.equal(await draftFix(a, row(), openai, { fetcher: openaiOk }), "Why: a | Fix: b | Check: c");
  assert.equal(oc[0].url, "https://api.openai.com/v1/responses");
  assert.equal(oc[0].headers.Authorization, "Bearer ok");
  assert.equal(oc[0].body.model, "m1");
  assert.equal(typeof oc[0].body.input, "string");
  assert.equal(openaiText({ output_text: "x" }), "x");
  let n1 = 0;
  const tokenFieldRefused = (async (_u: string, init: any) => {
    n1++;
    const b = JSON.parse(init.body);
    return b.max_output_tokens ? new Response("{}", { status: 400 }) : new Response(JSON.stringify({ output_text: "Fix: z" }), { status: 200 });
  }) as typeof fetch;
  assert.equal(await draftFix(a, row(), openai, { fetcher: tokenFieldRefused }), "Fix: z");
  assert.equal(n1, 2, "retries once without the token limit");

  // Claude (Messages API)
  const cc: any[] = [];
  const claudeOk = (async (_u: string, init: any) => {
    cc.push({ headers: init.headers, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ content: [{ type: "text", text: "Why: a\nFix: b\nCheck: c" }] }), { status: 200 });
  }) as typeof fetch;
  const claude = { provider: "anthropic" as const, apiKey: "k", model: "m" };
  assert.equal(await draftFix(a, row(), claude, { fetcher: claudeOk }), "Why: a | Fix: b | Check: c");
  assert.equal(cc[0].body.model, "m");
  assert.equal(cc[0].headers["x-api-key"], "k");
  let n = 0;
  const firstRefused = (async () => new Response("{}", { status: n++ === 0 ? 400 : 200 })) as typeof fetch;
  assert.equal(await draftFix(a, row(), claude, { fetcher: firstRefused }), null, "empty answer: no draft");
  assert.equal(n, 2, "tries the other API version once");

  const down = (async () => { throw new Error("offline"); }) as typeof fetch;
  assert.equal(await draftFix(a, row(), openai, { fetcher: down }), null);
  const denied = (async () => new Response("{}", { status: 401 })) as typeof fetch;
  assert.equal(await draftFix(a, row(), openai, { fetcher: denied }), null);
});

test("a new embed is named before the helper scripts it brings", () => {
  const now = { ...row(), scripts: { hosts: ["static.doubleclick.net", "www.google.com", "www.youtube.com"], count: 3, bytes: 1, frames: ["www.youtube.com"] } } as ResultRow;
  const causes = explainCauses(now, row(), D({ kinds: ["new-script"], newHosts: ["static.doubleclick.net", "www.google.com", "www.youtube.com"] }));
  assert.equal(causes[0], "Something new is embedded from www.youtube.com (plus 2 helper sources it loads)");
  const plain = explainCauses(row(), row(), D({ kinds: ["new-script"], newHosts: ["a.com", "b.com"] }));
  assert.equal(plain[0], "Something new is loading from a.com and b.com");
});
