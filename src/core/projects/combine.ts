// Jira epic grouping: a ticket's project merged into its epic's. Not `merge.ts`: that is bookmark sync's three-way merge.
import { keyOf } from './url-key';
import type { MergeEntry } from './merge-log';
import type { Project } from './types';

const manualId = (m: Project['manual'][number]): string => `${m.windowId} ${keyOf(m.url)}`;

/** The first of `items` per `id`, in order. */
function uniqueBy<T>(items: T[], id: (item: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const k = id(item);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/**
 * R's record for the merge log entry of K joining it: R as stored, its lists cut to the entries K also has (manual
 * entries, excluded URLs, saved tabs, linked PRs), since unmergeProject only asks whether K's entries were in R before;
 * `saved` kept (perhaps with no tab) when R had one; linkedKeys dropped. An entry costs O(K), not O(R): R grows by every
 * merge of a pass, so full copies made the log of n merges into one epic grow as n² (R2-SF-I1). Pure.
 */
export function mergeRecord(into: Project, from: Project): Project {
  const kManual = new Set(from.manual.map(manualId));
  const kExcluded = new Set(from.excluded);
  const kSaved = new Set((from.saved?.tabs ?? []).map((t) => keyOf(t.url)));
  const kLinked = new Set(from.linked.map((l) => l.url));
  const { manual, excluded, linked, saved, ...rest } = into;
  const rec: Project = {
    ...structuredClone(rest),
    manual: manual.filter((m) => kManual.has(manualId(m))).map((m) => ({ ...m })),
    excluded: excluded.filter((x) => kExcluded.has(x)),
    linked: linked.filter((l) => kLinked.has(l.url)).map((l) => ({ ...l })),
  };
  delete rec.linkedKeys;
  if (saved) rec.saved = { ...saved, tabs: saved.tabs.filter((t) => kSaved.has(keyOf(t.url))).map((t) => ({ ...t })) };
  return rec;
}

/**
 * R (`into`) absorbs K (`from`), spec "Merging projects into the root". `into` undefined: R is created from K's data with
 * key `rootKey`. `rootSummary` (the walk's summary of R's ticket, EG-R9) titles a created R, so the epic's group is not
 * titled by the story's summary; K's own `name` still carries over. K's closedFor/closedAt/closedIds are ignored, R's
 * archivedAt kept. Pure: neither input is mutated.
 */
export function mergeProjects(into: Project | undefined, from: Project, rootKey: string, now: number, rootSummary?: string): Project {
  const root: Project = into ?? {
    id: `${from.recipeId}:${rootKey}`, recipeId: from.recipeId, key: rootKey, createdAt: now, updatedAt: now,
    manual: [], excluded: [], linked: [],
  };
  const merged: Project = {
    ...root,
    manual: uniqueBy([...root.manual, ...from.manual], manualId).map((m) => ({ ...m })),
    excluded: [...new Set([...root.excluded, ...from.excluded])],
    linked: uniqueBy([...root.linked, ...from.linked], (l) => l.url).map((l) => ({ ...l })),
    updatedAt: now,
  };
  if (root.keep || from.keep) merged.keep = true;
  const name = root.name ?? from.name;
  if (name !== undefined) merged.name = name;
  const color = root.color ?? from.color;
  if (color !== undefined) merged.color = color;
  const summary = root.summary ?? rootSummary ?? (into ? from.summary : undefined);
  if (summary !== undefined) merged.summary = summary;
  // R's status only: K's (another ticket's) never stands for R's; R's own lookup fills it (R1-STATUS).
  if (root.status !== undefined) merged.status = { ...root.status };
  const site = root.site ?? from.site;
  if (site !== undefined) merged.site = site;
  const savedTabs = uniqueBy([...(root.saved?.tabs ?? []), ...(from.saved?.tabs ?? [])], (t) => keyOf(t.url)).map((t) => ({ ...t }));
  if (root.saved) merged.saved = { ...root.saved, tabs: savedTabs };
  else if (from.saved) merged.saved = { tabs: savedTabs, at: from.saved.at };
  return merged;
}

/**
 * Undoes the merge `e` (Backups "Merged projects", spec "Recoverable merges"): re-creates K from its record and removes
 * from R (`rNow`, R as stored now) what came only from K: manual entries, excluded URLs, saved tabs and linked PRs
 * absent from R's pre-merge record (`e.into`; none when the merge created R), the keys K brought from R's linked PR
 * keys, and the name, color and summary R took from K (R had none) unless R changed them since. R's later changes stay, and R is
 * kept even when the merge created it (the record is not deleted); K's `keep` goes only when R is left with nothing.
 * K gets `noRollUp`, so the roll-up does not merge it again, and a fresh closed clock (its tombstone, if any, stays).
 * A manual entry of K takes the tab id R's copy holds now (rebound since, perhaps), else none: a tab id names at most
 * one manual entry (M4-R58), and the record's ids may be from an earlier browser session. `rNow` undefined (R deleted since, EG-R11): K alone.
 * Pure: neither input is mutated.
 */
export function unmergeProject(rNow: Project | undefined, e: MergeEntry, now: number): { k: Project; r?: Project } {
  const from = e.from;
  const pre = e.into;
  const preManual = new Set((pre?.manual ?? []).map(manualId));
  const preExcluded = new Set(pre?.excluded ?? []);
  const preSaved = new Set((pre?.saved?.tabs ?? []).map((t) => keyOf(t.url)));
  const preLinked = new Set((pre?.linked ?? []).map((l) => l.url));
  const kManual = new Set(from.manual.map(manualId).filter((id) => !preManual.has(id)));
  const kExcluded = new Set(from.excluded.filter((x) => !preExcluded.has(x)));
  const kSaved = new Set((from.saved?.tabs ?? []).map((t) => keyOf(t.url)).filter((u) => !preSaved.has(u)));
  const kLinked = new Set(from.linked.map((l) => l.url).filter((u) => !preLinked.has(u)));

  // The tab ids R's copies of K's own entries hold now; they go back to K with them.
  const tabIds = new Map((rNow?.manual ?? []).flatMap((m) => (kManual.has(manualId(m)) && m.tabId !== undefined ? [[manualId(m), m.tabId] as const] : [])));
  const k: Project = {
    ...structuredClone(from),
    manual: from.manual.map(({ url, windowId }) => {
      const tabId = tabIds.get(manualId({ url, windowId }));
      return { url, windowId, ...(tabId !== undefined && { tabId }) };
    }),
    updatedAt: now,
    noRollUp: true,
  };
  // Restore is a user action: K's closed clock starts again (as R's does on a merge, spec "closedFor ignored"), else
  // K, closed for days before the merge, is pruned at the next worker start and its noRollUp with it (R10-CLOSEDRESTORE).
  delete k.closedFor;
  if (!rNow) return { k };

  const r: Project = {
    ...structuredClone(rNow),
    manual: rNow.manual.filter((m) => !kManual.has(manualId(m))).map((m) => ({ ...m })),
    excluded: rNow.excluded.filter((x) => !kExcluded.has(x)),
    linked: rNow.linked.filter((l) => !kLinked.has(l.url)).map((l) => ({ ...l })),
    updatedAt: now,
  };
  // The keys K brought (its own, and those K was searched by, e.g. a subtask merged into K earlier) are K's again: R's
  // linked PRs are searched without them, at the next card pass (R2-CR-I2). R's own key stays.
  const kKeys = new Set((from.linkedKeys ?? [from.key]).filter((x) => x !== rNow.key));
  const linkedKeys = (r.linkedKeys ?? []).filter((x) => !kKeys.has(x));
  if (linkedKeys.length > 1) r.linkedKeys = linkedKeys;
  else delete r.linkedKeys;
  delete r.linkedFetchedAt;
  if (r.saved) {
    const tabs = r.saved.tabs.filter((t) => !kSaved.has(keyOf(t.url)));
    if (tabs.length === 0 && !pre?.saved) delete r.saved;
    else r.saved = { ...r.saved, tabs };
  }
  // name, color, summary R took from K (R had none) go too, unless R changed them since (R2-CR-I3).
  for (const f of ['name', 'color', 'summary'] as const) {
    if (pre?.[f] === undefined && from[f] !== undefined && r[f] === from[f]) delete r[f];
  }
  // K's keep goes only when R is left with nothing of its own: un-keeping removes R's folder from sync and lets R be
  // pruned, so a kept R holding anything else (its own saved tabs, another story's pages, archived) stays kept. Linked
  // PRs don't count (R7-LINKEDKEEP): search results, never synced nor kept from the prune, searched again once R is open.
  const empty = r.manual.length === 0 && r.excluded.length === 0 && !r.saved?.tabs.length;
  if (!pre?.keep && from.keep && r.keep && empty && r.archivedAt === undefined) delete r.keep;
  return { k, r };
}
