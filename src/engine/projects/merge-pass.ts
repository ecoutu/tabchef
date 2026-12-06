// Jira epic grouping: the merge pass (spec "Merging projects into the root"). Before a live pass, every stored project
// of a rolling-up recipe whose key walks up to another root joins that root's project, recorded in the merge log first.
import { mergeProjects, mergeRecord } from '../../core/projects/combine';
import { MergeLogFull, type MergeEntry } from '../../core/projects/merge-log';
import type { Program } from '../../core/lang/types';
import type { Project } from '../../core/projects/types';
import type { Ref, WalkResult } from '../../core/sources/hierarchy';
import type { LiveState } from '../state';
import { log, type ProjectContext } from './context';
import { isArchived, isTomb, revive } from './helpers';

/** A walk with no tab: the resolver's `rollUp.walk` for a stored project's key (no tab, so no off-site check). */
export type StoredWalk = (ref: Ref, via: readonly string[] | undefined, stop?: (ref: Ref) => boolean) => WalkResult;

/**
 * Merges every stored, non-archived, non-noRollUp (EG-R23) project of a recipe with a live rolling-up rule whose key
 * walks to another root R (mergeProjects), unless R is archived (EG-R2: its archive stops the roll-up), the project
 * is another Jira site's (M3-R110), or K's or R's stored saved list could not be read (ProjectStore.unreadableSaved: a
 * merge would lose it; EG-R48). Only a walk that reached its root merges: a pending or unknown one never does, and
 * its `need` keys (EG-R5, EG-R24) are returned in `pending` for the caller to queue (afterPass), so stored projects
 * without open tabs are looked up when the toggle turns on ("on enable"), and again only while a key has no answer.
 * Each merge is added to the merge log before the store changes; a failed log write leaves that project unmerged (the
 * next pass tries again), and a full log (MergeLogFull) stops the pass's merges: the rest wait for a later pass. A
 * failed store write (R and K in one) rolls the log entry back and stops the pass's merges too.
 * Sticky entries of K are remapped to R and K's member tabs get a `project-merge` History entry. The store and
 * `st.projectTabs` are updated in place; `stored` is not: the returned list replaces it.
 */
export async function mergePass(ctx: ProjectContext, program: Program, stored: Project[], st: LiveState,
  walk: StoredWalk): Promise<{ projects: Project[]; pending: string[] }> {
  // Only recipes with a live rolling-up rule merge: `program` is the live one, so a paused (R13) or dry-run (R48)
  // rule is not in it, and its recipe's stored projects stay as they are until the rule runs again.
  const live = new Set(program.rules.flatMap((r) =>
    (r.recipeId && r.rule.actions.some((a) => 'assignProject' in a && a.assignProject.rollUp?.when === true) ? [r.recipeId] : [])));
  const rollUp = Object.fromEntries(Object.entries(program.rollUp ?? {}).filter(([id]) => live.has(id)));
  const byId = new Map(stored.map((p) => [p.id, p]));
  const pending = new Set<string>();
  const site = await ctx.deps.sources.jiraSite();
  // A project whose stored saved list this build cannot read keeps it only while it stays stored (ProjectStore
  // rawSaved): a merge would drop it from K (replace removes K) or overwrite it in R, and neither the merged project nor
  // the log record holds it, so Restore could not bring it back. Such a K or R is left as it is (as project sync does).
  const unreadable = await ctx.deps.store.unreadableSaved();
  // A stored project marked noRollUp (tombstoned included, EG-R23) is a root: a ticket under it merges into it (R10-SUBTASKS).
  const noRollUp = new Set(stored.filter((p) => p.noRollUp).map((p) => p.id));
  let merged = 0;
  for (const k of stored) {
    const r = rollUp[k.recipeId];
    if (!r || isArchived(k) || k.noRollUp || unreadable.has(k.id) || (k.site !== undefined && k.site !== site) || byId.get(k.id) !== k) continue;
    const w = walk({ kind: r.kind, id: k.key }, r.via, (x) => noRollUp.has(`${k.recipeId}:${x.id}`));
    if (!('root' in w)) {
      for (const n of w.need ?? []) pending.add(n);
      continue;
    }
    if (w.root.id === k.key) continue;
    const intoId = `${k.recipeId}:${w.root.id}`;
    const into = byId.get(intoId);
    if ((into && isArchived(into)) || unreadable.has(intoId)) continue;
    const now = ctx.now();
    const entry: MergeEntry = {
      id: `${now}:${k.id}`, at: now, recipeId: k.recipeId, from: structuredClone(k), intoId,
      ...(into && { into: mergeRecord(into, k) }),
      why: { source: w.via.join(', '), path: w.path.map((p) => p.id) },
    };
    try {
      await ctx.deps.mergeLog?.add(entry);
    } catch (e) {
      if (e instanceof MergeLogFull) {
        console.warn('[tabchef] merge log full: merges wait for a later pass', k.id);
        break;
      }
      console.warn('[tabchef] merge log write failed: project not merged', k.id, e);
      continue;
    }
    const next = mergeProjects(into, k, w.root.id, now, w.summary);
    // A live K keeps a tombstoned R's merge on the Projects page; the linked PRs are searched again for the new keys.
    if (into && isTomb(into) && !isTomb(k)) revive(next);
    // R's linked PRs stay searched by K's key (and the keys K was searched by) once K's tabs are gone (R2-CR-I2).
    next.linkedKeys = [...new Set([...(into?.linkedKeys ?? [w.root.id]), ...(k.linkedKeys ?? [k.key])])];
    delete next.linkedFetchedAt;
    // R and K in one write. A failed one (storage.local full) applied nothing: the log entry goes, and the rest of
    // the pass's merges wait for a later pass, as a full store refuses them too.
    try {
      await ctx.deps.store.replace([next], [k.id]);
    } catch (e) {
      console.warn('[tabchef] project store write failed: merges wait for a later pass', k.id, e);
      await ctx.deps.mergeLog?.remove(entry.id).catch((x: unknown) => console.warn('[tabchef] merge log rollback failed', entry.id, x));
      break;
    }
    byId.delete(k.id);
    byId.set(next.id, next);
    const tabIds = new Set(k.manual.flatMap((m) => (m.tabId === undefined ? [] : [m.tabId])));
    for (const [tabId, s] of st.projectTabs) {
      if (s.projectId !== k.id) continue;
      // A tab in K joined by K's own key now rolls into R by it (EG-R61); one rolled into K keeps the key that did.
      st.projectTabs.set(tabId, { ...s, projectId: next.id, ownKey: s.ownKey ?? k.key });
      tabIds.add(tabId);
    }
    for (const tabId of tabIds) log(ctx, tabId, `Joined ${w.root.id}: ${k.key} is in epic ${w.root.id}`, undefined, 'project-merge');
    merged++;
  }
  if (merged) ctx.deps.schedule?.('project');
  return { projects: [...byId.values()], pending: [...pending] };
}
