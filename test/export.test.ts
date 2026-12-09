import { test } from "node:test";
import assert from "node:assert/strict";
import { failReason, historyRows, latestRows, toCsv } from "../src/export.ts";

const line = (o: object) => JSON.stringify(o);

test("history rows: numbers rounded, failed tests get a plain reason, test pages skipped", () => {
  const rows = historyRows("2026-12-08", [
    line({ site: "GE", url: "https://goelite.com/a", score: 61, pass: false, error: null, lab: { lcp_ms: 4249, cls: 0.02, tbt_ms: 310.4 } }),
    line({ site: "D1CC", url: "https://day1cpt.com/ads", error: "HTTP 400: Lighthouse returned error: NO_FCP." }),
    line({ site: "GE", url: "https://goelite.com/dev-site-test", score: 50, error: null, lab: {} }),
    "not json",
  ], ["/dev-site-test"]);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { date: "2026-12-08", site: "GE", page: "/a", url: "https://goelite.com/a", score: 61, lcp_s: 4.2, cls: 0.02, tbt_ms: 310, pass: "no", status: "ok" });
  assert.equal(rows[1].status, "Page shows nothing to Google");
  assert.equal(rows[1].score, null);
});

test("alert and watch flags show in the status", () => {
  const [a, w] = historyRows("2026-12-08", [
    line({ site: "DOG", url: "https://cptdog.com/x", score: 40, pass: false, error: null, lab: { lcp_ms: 9000, cls: 0, tbt_ms: 0 }, alert: ["new-script"] }),
    line({ site: "DOG", url: "https://cptdog.com/y", score: 40, pass: false, error: null, lab: { lcp_ms: 9000, cls: 0, tbt_ms: 0 }, watch: ["slower"] }),
  ]);
  assert.equal(a.status, "alert");
  assert.equal(w.status, "watching");
});

test("latest rows: newest result per page, test count, current only if tested in the last 14 days", () => {
  const h = [
    ...historyRows("2026-11-01", [line({ site: "GE", url: "https://goelite.com/old", score: 10, pass: false, error: null, lab: { lcp_ms: 1000, cls: 0, tbt_ms: 0 } })]),
    ...historyRows("2026-12-01", [line({ site: "GE", url: "https://goelite.com/a", score: 20, pass: false, error: null, lab: { lcp_ms: 1000, cls: 0, tbt_ms: 0 } })]),
    ...historyRows("2026-12-08", [line({ site: "GE", url: "https://goelite.com/a", score: 90, pass: true, error: null, lab: { lcp_ms: 1000, cls: 0, tbt_ms: 0 } })]),
  ];
  const latest = latestRows(h);
  const a = latest.find((r) => r.page === "/a")!;
  assert.equal(a.score, 90);
  assert.equal(a.tests, 2);
  assert.equal(a.current, "yes");
  assert.equal(latest.find((r) => r.page === "/old")!.current, "no");
});

test("csv quotes commas and quotes, leaves empty cells for missing values", () => {
  assert.equal(toCsv([{ a: 'x,"y"', b: null }], ["a", "b"]), 'a,b\n"x,""y""",\n');
  assert.equal(failReason("Status code: 404"), "Error 404");
});
