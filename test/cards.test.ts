import { test } from "node:test";
import assert from "node:assert/strict";
import { alertCard, esc, parseDraft, summaryCard } from "../src/cards.ts";
import { sendCard } from "../src/lark.ts";
import type { Alert } from "../src/alerts.ts";
import type { ResultRow } from "../src/report.ts";

const t = { lcp_ms: 2500, cls: 0.1, tbt_ms: 200, inp_ms: 200 };
const text = (c: any) => JSON.stringify(c);

const alert: Alert = {
  site: "GE", url: "https://goelite.com/dev-site-test", template: "/dev-site-test", kinds: ["new-script"],
  changes: ["New script source: f.vimeocdn.com", "New embed (calendar, video, chat…): player.vimeo.com"],
  causes: ["Something new is embedded from player.vimeo.com (plus 1 helper source it loads)"],
  prevRunId: "2026-12-07_1529",
  playbook: [
    "Similar past fix: Video embed loading on page open (D1CU homepage, Oct). What worked: Add loading=\"lazy\" to the video iframe.",
    "Known issue: Orphaned blog-meeting pop-up still loads on every page (no button opens it).",
  ],
  draft: "Why: The Vimeo embed adds work on page load. | Fix: Show a poster; add <iframe loading=\"lazy\"> on click. | Check: Rerun the test.",
  draftBy: "OpenAI",
};

test("draft fix splits into Why / Fix / Check", () => {
  assert.deepEqual(parseDraft("Why: a | Fix: b | c | Check: d"), [
    { label: "Why", text: "a" }, { label: "Fix", text: "b c" }, { label: "Check", text: "d" },
  ]);
  assert.deepEqual(parseDraft("Just one line"), [{ label: "", text: "Just one line" }]);
});

test("page text is sent as literal characters", () => {
  assert.equal(esc("<link> *x* [a]"), "&#60;link&#62; &#42;x&#42; &#91;a&#93;");
});

test("alert card: header, labelled lines, the draft in its own block, details in a note", () => {
  const c: any = alertCard([alert], "8 Dec 2026", { "2026-12-07_1529": "7 Dec" });
  assert.equal(c.header.title.content, "SitePulse alert · 1 page got worse");
  assert.equal(c.header.template, "orange");
  const s = text(c);
  assert.match(s, /\*\*1\. GE \/dev-site-test\*\*/);
  assert.match(s, /\*\*What changed:\*\* New script source/);
  assert.match(s, /\*\*Past fix:\*\* Video embed loading on page open/);
  assert.match(s, /\*\*Draft fix \(OpenAI, check before using\)\*\*/);
  assert.match(s, /• \*\*Fix:\*\* Show a poster; add &#60;iframe/);
  assert.match(s, /Known issue: Orphaned blog-meeting/);
  assert.match(s, /tests up to 7 Dec/);
  const broken: any = alertCard([{ ...alert, kinds: ["broken"], playbook: [], draft: undefined }], "8 Dec 2026", {});
  assert.equal(broken.header.template, "red");
  assert.match(text(broken), /Past fix:\*\* none in the playbook yet/);
  assert.equal(alertCard([], "8 Dec 2026", {}), null);
});

test("summary card: headline numbers first, a line per site, a results button", () => {
  const row = (over: Partial<ResultRow>): ResultRow => ({
    run_id: "x", site: "GE", url: "https://goelite.com/a", reason: "one-off", strategy: "mobile", error: null, pass: false, score: 50,
    lab: { lcp_ms: 5200, cls: 0, tbt_ms: 300, fcp_ms: 1, si_ms: 1, bytes: 1 }, ...over,
  } as ResultRow);
  const c: any = summaryCard({
    dateLabel: "8 Dec 2026", strategy: "mobile", minutes: 2, rows: [row({}), row({ url: "https://goelite.com/b", error: "TimeoutError", lab: undefined })],
    siteCodes: ["GE"], sitemapErrors: {}, runLink: "https://github.com/x/actions/runs/1", dashboardUrl: "https://claude.ai/artifact/abc", thresholds: t,
    alertCount: 1, watching: 4, monthMinutes: 323,
  });
  assert.equal(c.header.title.content, "SitePulse daily check · 8 Dec 2026");
  const s = text(c);
  assert.match(s, /\*\*Tested:\*\* 1 page on 1 site in 2 min \(1 could not be tested\)/);
  assert.match(s, /\*\*Alerts:\*\* ⚠ 1 page got worse/);
  assert.match(s, /\*\*Watching:\*\* 4 pages/);
  assert.match(s, /\*\*GE\*\* 1 tested/);
  assert.match(s, /Could not be tested:\*\* GE \/b/);
  assert.match(s, /about 323 of 2,000 free/);
  assert.match(s, /"url":"https:\/\/github.com\/x\/actions\/runs\/1"/);
  assert.match(s, /"content":"Open the run on GitHub"/);
  assert.match(s, /"content":"View all pages"[^}]*\}?,?"url":"https:\/\/claude.ai\/artifact\/abc"/);
});

test("a refused card falls back to plain text", async () => {
  const sent: any[] = [];
  const lark = (async (_u: string, init: any) => {
    const b = JSON.parse(init.body);
    sent.push(b.msg_type);
    return new Response(JSON.stringify({ code: b.msg_type === "interactive" ? 11246 : 0 }), { status: 200 });
  }) as typeof fetch;
  await sendCard("https://hook", { header: { title: { content: "SitePulse alert" } } }, "SitePulse alert text", lark);
  assert.deepEqual(sent, ["interactive", "text"]);

  sent.length = 0;
  const ok = (async (_u: string, init: any) => (sent.push(JSON.parse(init.body).msg_type), new Response('{"code":0}'))) as typeof fetch;
  await sendCard("https://hook", { header: { title: { content: "SitePulse alert" } } }, "fallback", ok);
  assert.deepEqual(sent, ["interactive"], "an accepted card is not sent twice");
});
