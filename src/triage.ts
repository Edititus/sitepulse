// Triage: which changes alert today, which wait for the next-day recheck, and which
// are the same change on many pages of one site (one sitewide alert).
//
// Plain English: Google's test has bad days, when a page or a whole site comes back
// slower with nothing changed. So a page that only got slower goes on a watch list
// and is tested again in the next run; it alerts only if it is still slower. A new
// script or a broken page alerts straight away. When many pages of one site show
// exactly the same change (the same layout jump, the same new script), that is one
// shared cause, so it becomes one sitewide alert instead of dozens.

import type { AlertKind, Detection } from "./alerts.ts";
import { keyOf, readRows } from "./history.ts";
import type { ResultRow } from "./report.ts";

/** Only-slower changes wait for the next-day recheck; new scripts and broken pages don't. */
export function needsRecheck(kinds: AlertKind[]): boolean {
  return kinds.length > 0 && kinds.every((k) => k === "slower" || k === "now-failing");
}

/**
 * Pages on the watch list: those whose most recent result in the given run files was
 * marked "watch" (looked worse, waiting for the recheck). Oldest files first.
 */
export function watchList(files: string[]): Map<string, ResultRow> {
  const latest = new Map<string, ResultRow>();
  for (const f of files) for (const r of readRows(f)) if (!r.error && r.lab) latest.set(keyOf(r), r);
  return new Map([...latest].filter(([, r]) => r.watch?.length));
}

/** The latest result for each page, failed tests included. Oldest files first. */
export function latestAny(files: string[]): Map<string, ResultRow> {
  const latest = new Map<string, ResultRow>();
  for (const f of files) for (const r of readRows(f)) latest.set(keyOf(r), r);
  return latest;
}

/**
 * A short key for changes that can be shared by many pages: the exact same layout jump,
 * or the exact same new script sources. Other changes (e.g. slower main content) differ
 * page to page and return null.
 */
export function sharedKey(d: Detection, row: ResultRow): string | null {
  if (!d.kinds.length || d.kinds.includes("broken")) return null;
  if (d.kinds.length === 1 && d.kinds[0] === "new-script" && d.newHosts.length) {
    return `new ${[...d.newHosts].sort().join(",")}`;
  }
  if (needsRecheck(d.kinds) && d.metrics.length === 1 && d.metrics[0] === "cls" && typeof row.lab?.cls === "number") {
    return `cls ${row.lab.cls.toFixed(3)}`;
  }
  return null;
}

export interface SharedGroup {
  site: string;
  key: string;
  members: number[]; // indexes into the run's rows
}

/** Groups of at least `min` pages on the same site with the same shared key. */
export function sharedGroups(items: Array<{ index: number; site: string; key: string | null }>, min: number): SharedGroup[] {
  const groups = new Map<string, SharedGroup>();
  for (const it of items) {
    if (!it.key) continue;
    const k = `${it.site} ${it.key}`;
    if (!groups.has(k)) groups.set(k, { site: it.site, key: it.key, members: [] });
    groups.get(k)!.members.push(it.index);
  }
  return [...groups.values()].filter((g) => g.members.length >= min);
}
