// Projects: a project's saved tab list (M4 T7), as the pass and Close and save record it.
import { keyOf } from '../../core/projects/url-key';
import type { SavedTab } from '../../core/projects/types';
import type { Snapshot } from '../../core/types';
import { tabBarOrder, urlOf } from './helpers';

/** A saved tab list (M4 T7) of the tabs `ids`, in tab-bar order, each with its Chrome group's title. */
export function savedTabs(snap: Snapshot, ids: Set<number>): SavedTab[] {
  return tabBarOrder(
    snap,
    snap.tabs.filter((t) => ids.has(t.id)),
  ).map((t) => {
    const group = t.groupId === -1 ? undefined : snap.groups.find((g) => g.id === t.groupId)?.title;
    return { url: urlOf(t), title: t.title, ...(group && { group }), ...(t.pinned && { pinned: true }) };
  });
}
/**
 * M4-R14: a frozen saved list (`saved.closed`) grown by the open members `open` (tab-bar order) not in it, nothing
 * removed. Each new tab goes right after the open member before it in the tab bar, else right before the first open
 * member of the list, else (no open member is in the list) at the end. M4-R21 uses it the other way round: the open
 * members grown by the saved URLs that stay, each placed by its neighbours in the saved list.
 */
export function growFrozen(saved: SavedTab[], open: SavedTab[], key: (url: string) => string): SavedTab[] {
  const list = [...saved];
  let after = -1;
  let lead: SavedTab[] = [];
  for (const t of open) {
    const i = list.findIndex((x) => key(x.url) === key(t.url));
    if (i >= 0) {
      if (after < 0 && lead.length) {
        list.splice(i, 0, ...lead);
        after = i + lead.length;
        lead = [];
      } else after = i;
    } else if (after >= 0) list.splice(++after, 0, t);
    else if (!lead.some((x) => key(x.url) === key(t.url))) lead.push(t);
  }
  return [...list, ...lead];
}
/**
 * M4-R21/M4-R41: for each open member (`open[i]`), the index of the one saved entry it replaces, if any: the entry with
 * its exact URL (keyOf), else the first unclaimed one with its dedupe key (`key`) whose own URL was a member at the
 * previous pass (`wasMember`, M4-R43): such an entry leaves anyway, so a claim by key only places the new URL and keeps
 * its saved group, never decides which URLs stay. Every exact match is made first.
 */
function claimSaved(
  saved: SavedTab[],
  open: SavedTab[],
  key: (url: string) => string,
  wasMember: (url: string) => boolean,
): (number | undefined)[] {
  const taken = new Set<number>();
  const out: (number | undefined)[] = open.map(() => undefined);
  for (const match of [keyOf, key]) {
    for (const [i, t] of open.entries()) {
      if (out[i] !== undefined) continue;
      const k = match(t.url);
      const j = saved.findIndex((s, n) => !taken.has(n) && match(s.url) === k && (match === keyOf || wasMember(s.url)));
      if (j < 0) continue;
      taken.add(j);
      out[i] = j;
    }
  }
  return out;
}
/**
 * M4-R21: an unfrozen saved list (kept or not, M4-R51) `saved` refreshed by the open members `open` (tab-bar order),
 * given `before`, this project's members at the previous pass (keyOf → group title). Each open member replaces the
 * entry claimSaved gives it (keeping that entry's group unless the tab's group changed since the previous pass), a
 * saved URL whose tab was a member at the previous pass and is gone leaves, and every other saved URL stays at its
 * place. Used by the pass and by Close and save (M4-R44), so both record the same list.
 */
export function refreshSaved(
  saved: SavedTab[],
  open: SavedTab[],
  before: Map<string, string> | undefined,
  key: (url: string) => string,
): SavedTab[] {
  const claim = claimSaved(saved, open, key, (u) => before?.has(keyOf(u)) ?? false);
  const current = open.map((t, i) => {
    const s = claim[i] === undefined ? undefined : saved[claim[i]];
    const was = before?.get(keyOf(t.url)) ?? (s && before?.get(keyOf(s.url)));
    if (!s || (was !== undefined && was !== (t.group ?? ''))) return t;
    const kept: SavedTab = { ...t };
    if (s.group === undefined) delete kept.group;
    else kept.group = s.group;
    return kept;
  });
  // The saved list with each claimed entry as its open tab (an anchor for growFrozen) and the entries that leave (their
  // own URL was a member at the previous pass, and nothing claimed them) dropped.
  const by = new Map(claim.flatMap((j, i) => (j === undefined ? [] : [[j, current[i]!] as const])));
  const stays = saved.flatMap((t, j) => by.get(j) ?? (before?.has(keyOf(t.url)) ? [] : [t]));
  return growFrozen(current, stays, keyOf);
}
/**
 * What makes a saved tab list differ for the user (M4 T7): URLs, order, groups and pinning, never titles (a title that
 * keeps changing would rewrite the store and bump updatedAt every pass).
 */
export const savedShape = (tabs: SavedTab[]): string => JSON.stringify(tabs.map((t) => [t.url, t.group, t.pinned]));
