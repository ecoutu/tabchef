// Jira epic grouping: the merge log as Backups' "Merged projects" lists it, Restore and Merge again (spec "Recoverable
// merges"). The merges themselves are merge-pass.ts's.
import { mergeProjects, unmergeProject } from '../../core/projects/combine';
import { newestFirst, type MergeEntry, type MergeSummary } from '../../core/projects/merge-log';
import type { Project } from '../../core/projects/types';
import { isJiraTicketTab } from '../../core/url/jira-ticket';
import { log, type ProjectContext } from './context';
import { isTomb, revive } from './helpers';

const keyOf = (e: MergeEntry): string => e.intoId.slice(e.recipeId.length + 1);

/** A newer entry merged the same K again: this entry's record is out of date, so it can't be restored or re-merged. */
const superseded = (all: MergeEntry[], e: MergeEntry): boolean => all.some((x) => x.from.id === e.from.id && x.at > e.at);

/** The entry `id`, unless it is not found or K was merged again since. */
async function entry(ctx: ProjectContext, id: string): Promise<MergeEntry> {
  const all = (await ctx.deps.mergeLog?.list()) ?? [];
  const e = all.find((x) => x.id === id);
  if (!e) throw new Error('not found');
  if (superseded(all, e)) throw new Error('merged again since');
  return e;
}

/** The merge log, newest first, by key: "STORY-5 merged into EPIC-1"; an entry merged again since is `superseded`. */
export async function merges(ctx: ProjectContext): Promise<MergeSummary[]> {
  const all = (await ctx.deps.mergeLog?.list()) ?? [];
  return all.map((e) => ({
    id: e.id, at: e.at, from: e.from.key, into: keyOf(e), ...(e.restoredAt !== undefined && { restoredAt: e.restoredAt }),
    ...(superseded(all, e) && { superseded: true as const }),
  }));
}

/**
 * Restore (unmergeProject): K comes back from its record, marked noRollUp, and R loses what came from K alone. R
 * deleted since (EG-R11): K alone. K stored now (re-created since, or the merge's store write failed): the record is
 * folded into it (mergeProjects, K's own fields win), a tombstoned K revived. The open tabs of K (its manual entries'
 * tabs, and R's sticky tabs showing K's ticket: its page, or a board with it in its popup) are moved back to K and get
 * a `project-unmerge` History entry; the next pass regroups them. Fails 'not found' / 'merged again since' / 'already
 * restored', and while R's own newest merge (R merged into R′ since, e.g. a story given its epic after its subtask
 * merged) is not restored: "<R> has since been merged into <R′>: restore that merge first", since K's pages are in R′
 * now (R6-CHAINRESTORE; EG-R11's "R deleted" means R is not stored and not merged since). A failed mark of the log
 * entry only warns: K is restored by then, and a second Restore changes nothing in K or R and retries the mark. A user
 * action, so it applies under global dry run (as archive does, M4-R11).
 */
export function restoreMerge(ctx: ProjectContext, id: string): Promise<void> {
  return ctx.serial(async () => {
    const e = await entry(ctx, id);
    if (e.restoredAt !== undefined) throw new Error('already restored');
    const later = ((await ctx.deps.mergeLog?.list()) ?? []).filter((x) => x.from.id === e.intoId && x.at > e.at).sort(newestFirst)[0];
    if (later && later.restoredAt === undefined) throw new Error(`${keyOf(e)} has since been merged into ${keyOf(later)}: restore that merge first`);
    const now = ctx.now();
    const stored = await ctx.deps.store.list();
    const kNow = stored.find((p) => p.id === e.from.id);
    const rNow = stored.find((p) => p.id === e.intoId);
    const { k: restored, r } = unmergeProject(rNow, e, now);
    // K stored now (a K' re-created since: toggle off, Jira down, another device's copy; or the merge's store write
    // failed): the record is folded into it, since R loses K's pages either way. A tombstoned K' comes back with them.
    let k: Project = restored;
    if (kNow) {
      k = { ...mergeProjects(kNow, restored, kNow.key, now), noRollUp: true };
      if (isTomb(kNow) && !isTomb(restored)) revive(k);
      delete k.closedFor; // kNow's clock starts again too (R10-CLOSEDRESTORE)
    }
    await ctx.deps.store.put(...(r ? [k, r] : [k]));
    // K is restored once the store write is done: a failed mark (storage error) must not report a failed Restore. The
    // row then offers Restore again, which is harmless (it changes nothing in K or R) and retries the mark.
    await ctx.deps.mergeLog?.markRestored(id, now).catch((err: unknown) => console.warn('tabchef: could not mark the merge restored', err));
    const st = await ctx.deps.state();
    const tabIds = new Set(k.manual.flatMap((m) => (m.tabId === undefined ? [] : [m.tabId])));
    for (const [tabId, s] of st.projectTabs) {
      if (s.projectId !== e.intoId || !isJiraTicketTab(s.url, k.key)) continue;
      st.projectTabs.set(tabId, { ...s, projectId: k.id });
      tabIds.add(tabId);
    }
    for (const tabId of tabIds) log(ctx, tabId, `Restored ${k.key} from ${keyOf(e)}`, undefined, 'project-unmerge');
    ctx.deps.schedule?.('project');
  });
}

/**
 * Merge again: clears K's noRollUp; the entry stays restored (its record is out of date once K changes). The next pass
 * merges K again, with a new log entry. Fails 'not found' / 'merged again since'.
 */
export function allowMerge(ctx: ProjectContext, id: string): Promise<void> {
  return ctx.serial(async () => {
    const e = await entry(ctx, id);
    const k = (await ctx.deps.store.list()).find((p) => p.id === e.from.id);
    if (k?.noRollUp) {
      const next = { ...k };
      delete next.noRollUp;
      await ctx.deps.store.put(next);
    }
    ctx.deps.schedule?.('project');
  });
}
