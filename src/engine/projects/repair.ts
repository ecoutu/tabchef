// Projects: keeping stored membership right when tab ids change under it: an undo reopening a closed tab, a browser
// restart (stale manual tab ids) and tabs.onReplaced.
import { liveProgram } from '../../core/lang/dry-run';
import { hasOwnTab } from '../../core/projects/resolve';
import type { Program } from '../../core/lang/types';
import type { Project } from '../../core/projects/types';
import type { Snapshot } from '../../core/types';
import { saveState } from '../state';
import type { ProjectContext } from './context';
import { IDS_STALE_KEY, isArchived, isTomb, movesOf, norm, revive, setTabIds, urlOf } from './helpers';

/**
 * SafetyService.beforeUndo: a recently-closed entry of a Close group is about to be reopened. Revives its tombstone
 * first, so the restored tab rejoins the same project (rules by key, a manual entry through bindUndone). The undo of
 * a Close and archive (M4 T9) unarchives it too.
 */
export function onUndo(ctx: ProjectContext, entryId: string): Promise<void> {
  return ctx.serial(async () => {
    const p = (await ctx.deps.store.list()).find((x) => (isTomb(x) || isArchived(x)) && x.closedIds?.includes(entryId));
    if (!p) return;
    revive(p);
    delete p.archivedAt;
    p.updatedAt = ctx.now();
    await ctx.deps.store.put(p);
  });
}

/**
 * SafetyService.onUndone: an undo reopened the closed tab `closedTabId` as `tabId` at `url`. Undo gives back the
 * membership the closed tab had (#150, M4-R53): the manual entry that held the closed tab (its id, at that URL) takes
 * the new tab, whichever close it was (Close group, auto-close, a popup close, dedupe, Ask). A tab that was in a
 * project only by sitting in its group, or in none, comes back ungrouped. Local state, like onReplaced: updatedAt is
 * not bumped. A user action, so it applies under global dry run too (R50).
 */
export function bindUndone(ctx: ProjectContext, closedTabId: number, tabId: number, url: string): Promise<void> {
  return ctx.serial(async () => {
    const [program, stored, snap] = await Promise.all([
      ctx.deps.getProgram(),
      ctx.deps.store.list(),
      ctx.deps.port.snapshot(),
    ]);
    const live = new Set(snap.tabs.map((t) => t.id));
    const key = norm(program, url);
    const held = (m: Project['manual'][number]): boolean =>
      m.tabId === closedTabId && !hasOwnTab(m.tabId, live) && norm(program, m.url) === key;
    const p = stored.find((x) => x.manual.some(held));
    if (!p) return;
    // Not when another entry already holds the tab (a pass rebound it in the project's group, M4-R58).
    if (setTabIds(stored, movesOf([p], held, tabId)).size === 0) return;
    await ctx.deps.store.put(p);
    ctx.deps.schedule?.('project');
  });
}

/**
 * After a browser start (runtime.onStartup, browserStarted), the next pass's check (once): Chrome numbers tabs from a
 * low counter again, so a stored manual tabId may now name an unrelated tab. An id is kept only if its tab is at the
 * entry's URL now; the others are dropped, so no later tab that reuses one is taken as the entry's own (or makes `join`
 * delete the entry). Those entries take their restored tabs in their project's group (`rebound`). It runs under
 * global dry run and with no projects recipe on too: the ids are stale whatever the settings. Nothing else sweeps (an
 * extension update or reload, a worker restart, a settings change): ids are still valid then, and an own tab on
 * another page for now keeps its id, so it is a member again when it comes back (M4-R59). Local state, like
 * onReplaced: updatedAt is not bumped (M4-R31). A failure is retried at the next pass.
 *
 * The storage.session flag is cleared only once the sweep's store write succeeded. If clearing it fails, this worker
 * does not sweep again (a sweep later in the session would drop the ids of own tabs on another page for now, M4-R59);
 * it writes the flag again at each next pass until that succeeds. Only a new worker that starts before then sweeps
 * again, with that cost.
 */
export async function dropStaleIds(ctx: ProjectContext, snap: Snapshot, program: Program): Promise<void> {
  if (ctx.idsStale === false) {
    if (ctx.idsClearUnwritten) await clearIdsStale(ctx);
    return;
  }
  try {
    if (ctx.idsStale === undefined) {
      const v = ctx.deps.session ? (await ctx.deps.session.get(IDS_STALE_KEY)) === true : false;
      ctx.idsStale ??= v; // browserStarted may have set it while the read was pending: keep its true
    }
    if (!ctx.idsStale) return;
    // Read here, not the pass's list: a failed put leaves the pass's projects untouched.
    const stored = await ctx.deps.store.list();
    const at = new Map(snap.tabs.map((t) => [t.id, norm(program, urlOf(t))]));
    const stale = (m: Project['manual'][number]): boolean =>
      m.tabId !== undefined && at.get(m.tabId) !== norm(program, m.url);
    const changed = stored.filter((p) => p.manual.some(stale));
    for (const p of changed) p.manual = p.manual.map((m) => (stale(m) ? { url: m.url, windowId: m.windowId } : m));
    if (changed.length) await ctx.deps.store.put(...changed);
    ctx.idsStale = false;
  } catch (e) {
    console.warn('[tabchef] stale tab id check failed (retried at the next pass)', e);
    return;
  }
  ctx.idsClearUnwritten = true;
  await clearIdsStale(ctx);
}

/** dropStaleIds is done: storage.session's IDS_STALE_KEY = false, so a new worker in this browser session does not sweep. */
async function clearIdsStale(ctx: ProjectContext): Promise<void> {
  try {
    await ctx.deps.session?.set(IDS_STALE_KEY, false);
    ctx.idsClearUnwritten = false;
  } catch (e) {
    console.warn('[tabchef] clearing the stale tab id flag failed (retried at the next pass)', e);
  }
}

/**
 * runtime.onStartup: a new browser session, so the stored manual tab ids are checked (dropStaleIds) now, and by the
 * next pass if this worker stops first (the flag is in storage.session). Now rather than at the next live pass: under
 * global dry run this session's ids would otherwise be checked once dry run is off.
 */
export async function browserStarted(ctx: ProjectContext): Promise<void> {
  ctx.idsStale = true;
  ctx.idsClearUnwritten = false;
  await ctx.deps.session?.set(IDS_STALE_KEY, true);
  return ctx.serial(async () =>
    dropStaleIds(ctx, await ctx.deps.port.snapshot(), liveProgram(await ctx.deps.getProgram())),
  );
}

/** tabs.onReplaced (discard / prerender swap): manual and sticky membership move to the new tab id. */
export function onReplaced(ctx: ProjectContext, added: number, removed: number): Promise<void> {
  return ctx.serial(async () => {
    const st = await ctx.deps.state();
    const e = st.projectTabs.get(removed);
    if (e) {
      st.projectTabs.delete(removed);
      st.projectTabs.set(added, e);
      await saveState(st);
    }
    const stored = await ctx.deps.store.list();
    // `added` is new this browser session, so an entry holding it holds a stale id (not swept yet, M4-R59): it lets
    // go, keeping its URL, and the replace wins. Local state, so updatedAt is not bumped (M4-R31).
    const stale = stored.some((p) => p.manual.some((m) => m.tabId === removed))
      ? stored.filter((p) => p.manual.some((m) => m.tabId === added))
      : [];
    for (const p of stale)
      p.manual = p.manual.map((m) => (m.tabId === added ? { url: m.url, windowId: m.windowId } : m));
    const changed = new Set([
      ...stale,
      ...setTabIds(
        stored,
        movesOf(stored, (m) => m.tabId === removed, added),
      ),
    ]);
    if (changed.size) await ctx.deps.store.put(...changed);
  });
}
