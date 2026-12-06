// Jira epic grouping: a ticket's project merged into its epic's. Not `merge.ts`: that is bookmark sync's three-way merge.
import { keyOf } from './url-key';
import type { Project } from './types';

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
 * entries, excluded URLs, saved tabs, linked PRs), since a restore only asks whether K's entries were in R before;
 * `saved` kept (perhaps with no tab) when R had one; linkedKeys dropped. An entry costs O(K), not O(R): R grows by every
 * merge of a pass, so full copies made the log of n merges into one epic grow as n² (R2-SF-I1). Pure.
 */
export function mergeRecord(into: Project, from: Project): Project {
  const manualOf = (m: Project['manual'][number]): string => `${m.windowId} ${keyOf(m.url)}`;
  const kManual = new Set(from.manual.map(manualOf));
  const kExcluded = new Set(from.excluded);
  const kSaved = new Set((from.saved?.tabs ?? []).map((t) => keyOf(t.url)));
  const kLinked = new Set(from.linked.map((l) => l.url));
  const { manual, excluded, linked, saved, ...rest } = into;
  const rec: Project = {
    ...structuredClone(rest),
    manual: manual.filter((m) => kManual.has(manualOf(m))).map((m) => ({ ...m })),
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
    manual: uniqueBy([...root.manual, ...from.manual], (m) => `${m.windowId} ${keyOf(m.url)}`).map((m) => ({ ...m })),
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
