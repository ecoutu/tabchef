// Projects: the user's actions on a whole project: close (and save), reopen, Keep, archive, unarchive, delete; and
// project sync's write (syncApply).
import { isOwnGroup, projectGroupTitle } from '../../core/projects/resolve';
import type { Project } from '../../core/projects/types';
import type { TabSnap } from '../../core/types';
import { join } from './actions';
import { log, type ProjectContext } from './context';
import { isArchived, norm, openPrefixes, revive, urlOf } from './helpers';
import { previousMembers, resolve } from './resolve';
import { growFrozen, refreshSaved, savedTabs } from './saved-list';

/**
 * Closes the project's tabs except protected ones, the active ones last (closing the active tab closes the popup).
 * When none remains the project becomes a tombstone (M3-R84), so undo restores it whole. `ids`: the closed tabs'
 * recently-closed entries, which the popup's Undo reopens (recent.undo); M1's undo (banner / notification) is
 * offered for all of them at once. A kept project (`keep`, M4 T7) with nothing open stays stored.
 */
export function closeGroup(
  ctx: ProjectContext,
  projectId: string,
): Promise<{ closed: number; skipped: number; ids: string[] }> {
  return ctx.serial(() => close(ctx, projectId, false));
}

/**
 * Close and save (M4 T7): records the project's open tabs as its saved tab list (tab-bar order, group titles; an
 * existing list keeps the saved URLs the pass keeps, M4-R44), keeps it (`keep`: never pruned) and closes them as
 * closeGroup does: protected tabs stay open and stay in the list, and undo revives a fully closed project (M3-R84).
 * With no tab open the previous list stays. A user action, so it applies under global dry run too (R50), as
 * closeGroup does.
 */
export function closeAndSave(
  ctx: ProjectContext,
  projectId: string,
): Promise<{ closed: number; skipped: number; ids: string[] }> {
  return ctx.serial(() => close(ctx, projectId, true));
}

async function close(
  ctx: ProjectContext,
  projectId: string,
  save: boolean,
): Promise<{ closed: number; skipped: number; ids: string[] }> {
  const snap = await ctx.deps.port.snapshot();
  const { program, assignments, projects, defs } = await resolve(ctx, snap);
  const p = projects.find((x) => x.id === projectId);
  if (!p) throw new Error('unknown project');
  if (isArchived(p)) throw new Error('this project is archived');
  const def = defs.find((d) => d.recipeId === p.recipeId);
  const prefixes = openPrefixes(projects, new Set([...assignments.values()].map((a) => a.projectId)));
  const title = def ? projectGroupTitle(def, p, prefixes) : (p.name ?? p.key); // as its card names it (a Manual one: its name)
  const ids: string[] = [];
  let skipped = 0;
  const members = snap.tabs.filter((x) => assignments.get(x.id)?.projectId === projectId);
  if (save) {
    p.keep = true;
    // Marked closed: the protected tabs left open never shrink the list until reopen. The list recorded is the one
    // the pass keeps (M4-R44), never only the tabs open here: a list already frozen by an earlier Close and save (a
    // protected tab stayed open) only grows (M4-R14), or a second one would drop the tabs the first one closed; any
    // other list, kept or not (the pass maintains both, M4-R51), gets the M4-R21 refresh (under global dry run too,
    // where no pass ran), so a saved URL never open here (synced from another device, a variant reopen skips) stays
    // and only a close this device saw removes one; a project with no list records its open tabs.
    if (members.length > 0) {
      const open = savedTabs(snap, new Set(members.map((t) => t.id)));
      const key = (u: string): string => norm(program, u);
      const tabs = p.saved?.closed
        ? growFrozen(p.saved.tabs, open, key)
        : p.saved
          ? refreshSaved(p.saved.tabs, open, (await previousMembers(ctx)).get(p.id), key)
          : open;
      p.saved = { tabs, at: ctx.now(), closed: true };
    } else if (p.saved) p.saved.closed = true;
    p.updatedAt = ctx.now();
    await ctx.deps.store.put(p); // before closing: a worker restart mid-close keeps the list
  }
  for (const t of [...members.filter((x) => !x.active), ...members.filter((x) => x.active)]) {
    if (ctx.deps.safety.isProtected(t)) {
      skipped++;
      continue;
    }
    try {
      await ctx.deps.port.closeTab(t.id);
    } catch {
      skipped++;
      continue;
    }
    const groupTitle = snap.groups.find((g) => g.id === t.groupId)?.title;
    ids.push(
      ctx.deps.recentlyClosed.add({
        url: urlOf(t),
        title: t.title,
        ...(groupTitle && { groupTitle }),
        windowId: t.windowId,
        tabId: t.id,
        reason: 'project-closed',
        at: ctx.now(),
      }),
    );
    log(ctx, t.id, `Closed with project ${p.key}`, undefined, 'project-close');
  }
  if (skipped === 0 && ids.length > 0) {
    p.closedAt = ctx.now();
    p.closedIds = ids;
    p.updatedAt = ctx.now();
    await ctx.deps.store.put(p);
  } else if (save) await ctx.deps.store.put(p);
  else if (skipped === 0 && !p.keep) await ctx.deps.store.remove(projectId); // nothing open: nothing to undo
  await ctx.done.drop(projectId); // off the Finished tab at once; a listing lists it again while tabs of it stay open
  ctx.deps.schedule?.('project');
  if (ids.length > 0 && ctx.deps.toast) {
    const after = await ctx.deps.port.snapshot();
    const focused = after.tabs.find((t) => t.active && after.windows.some((w) => w.focused && w.id === t.windowId));
    ctx.deps.toast(ids, `Closed ${ids.length} ${ids.length === 1 ? 'tab' : 'tabs'} with project ${title}.`, focused);
  }
  return { closed: ids.length, skipped, ids };
}

/**
 * Reopens the project's saved tab list (M4 T7) in background tabs, in saved order (the reconciler then groups them),
 * in the window holding its open tabs, else the last window that held it (its newest manual entry's), else the
 * focused one (placement: T16). A saved URL already open (dedupe's normalization) is not opened again. A tab no
 * project holds, ungrouped or in this project's own group, joins instead; a tab another project or a rule's group holds
 * stays where it is (#150, M4-R53),
 * and `elsewhere` counts those (absent when none), so the frozen list keeps them. Each tab Reopen opens joins by id as
 * a manual member when the recipe takes them (else by its rules). A closed (tombstoned) project is revived, an
 * archived one unarchived (M4 T9: "Archived: reopen?"). A user action, so it applies under global dry run too (R50).
 * Returns how many tabs it opened.
 * A saved tab that can't open in that window (closed meanwhile) is tried once more in Chrome's own choice of window. A
 * saved tab Chrome still refuses (a `javascript:` URL) never stops the others: `failed` counts them (absent when none
 * failed).
 */
export function reopen(
  ctx: ProjectContext,
  projectId: string,
): Promise<{ opened: number; failed?: number; elsewhere?: number }> {
  return ctx.serial(async () => {
    const snap = await ctx.deps.port.snapshot();
    const { program, projects, assignments, heldTabIds } = await resolve(ctx, snap);
    const p = projects.find((x) => x.id === projectId);
    if (!p) throw new Error('unknown project');
    const def = program.projects?.find((d) => d.recipeId === p.recipeId);
    if (!def) throw new Error(`turn on the recipe ${(await ctx.deps.recipeName?.(p.recipeId)) ?? p.recipeId} first`);
    const normal = new Set(snap.windows.filter((w) => w.type === 'normal').map((w) => w.id));
    const windowId =
      snap.tabs.find((t) => assignments.get(t.id)?.projectId === projectId && normal.has(t.windowId))?.windowId ??
      [...p.manual].reverse().find((m) => normal.has(m.windowId))?.windowId ??
      snap.windows.find((w) => w.focused && normal.has(w.id))?.id;
    const saved = p.saved?.tabs ?? [];
    revive(p);
    delete p.archivedAt;
    // Frozen until the open tabs cover the list again (the pass then thaws it): a tab that fails to open or
    // redirects before the next pass (leaving its URL-matched manual entry) never shrinks it.
    if (p.saved && p.saved.tabs.length > 0) p.saved.closed = true;
    p.updatedAt = ctx.now();
    await ctx.deps.store.put(p);
    const manual = def.join.includes('manual');
    // The open tab Reopen uses per saved URL: one of this project's, else one it may take (no project holds it, and
    // it is ungrouped or in this project's group), else one held elsewhere (#150: left there and counted). A tab
    // another project's manual entry holds by id is that project's own tab on another page for now (that project
    // open, closed or archived): join would delete the entry (M4-R53, M4-R58, M4-R60). This project's own tab showing
    // a saved page joins as that page; its entry at its old page keeps the URL (join, M4-R61).
    // Its title head as the next pass names its group (open once reopened): a GitHub issue project's `#N` group may
    // be another repo's.
    const ownGroup = isOwnGroup(
      def,
      p,
      openPrefixes(projects, new Set([...[...assignments.values()].map((a) => a.projectId), p.id])),
    );
    const groupTitle = new Map(snap.groups.map((g) => [g.id, g.title]));
    const ownIds = new Set(p.manual.flatMap((m) => (m.tabId === undefined ? [] : [m.tabId])));
    const rank = (t: TabSnap): number => {
      const holder = assignments.get(t.id)?.projectId;
      if (holder === projectId) return 0;
      if (holder !== undefined || (heldTabIds.has(t.id) && !ownIds.has(t.id))) return 2;
      return t.groupId === -1 || ownGroup(groupTitle.get(t.groupId)) ? 1 : 2;
    };
    const openAt = new Map<string, { t: TabSnap; rank: number }>();
    for (const t of snap.tabs) {
      if (!normal.has(t.windowId) || t.incognito) continue;
      const k = norm(program, urlOf(t));
      const r = rank(t);
      if ((openAt.get(k)?.rank ?? 3) > r) openAt.set(k, { t, rank: r });
    }
    const seen = new Set<string>();
    let opened = 0;
    let failed = 0;
    let elsewhere = 0;
    for (const s of saved) {
      const k = norm(program, s.url);
      if (seen.has(k)) continue;
      seen.add(k);
      const o = openAt.get(k);
      if (o) {
        if (o.rank === 2) elsewhere++;
        else if (o.rank === 1 && manual) await join(ctx, program, projects, p, o.t.id, o.t.windowId, urlOf(o.t));
        continue;
      }
      let tabId: number | undefined;
      let into = windowId;
      try {
        tabId = await ctx.deps.port.createTab({
          url: s.url,
          active: false,
          ...(into !== undefined && { windowId: into }),
        });
      } catch {
        // The window may have closed meanwhile: one retry in Chrome's own choice of window.
        if (into !== undefined) {
          into = undefined;
          tabId = await ctx.deps.port.createTab({ url: s.url, active: false }).catch(() => undefined);
        }
      }
      if (tabId === undefined) {
        failed++;
        continue;
      }
      opened++;
      if (!manual) continue;
      const at = into ?? (await ctx.deps.port.snapshot()).tabs.find((x) => x.id === tabId)?.windowId ?? -1;
      await join(ctx, program, projects, p, tabId, at, s.url);
    }
    ctx.deps.schedule?.('project');
    return { opened, ...(failed > 0 && { failed }), ...(elsewhere > 0 && { elsewhere }) };
  });
}

/**
 * Project sync (M4 T14): `plan` gets the stored projects, the ids of projects with open member tabs (this pass's
 * membership), those whose stored saved list could not be read (ProjectStore.unreadableSaved) and each project's own
 * group title (as its card names it, see toSynced), inside the queue, and its `put` / `remove` are stored there, so a
 * sync never races a user action or a pass. Applies under global dry run too (the stored data only). Returns what
 * `plan` returned.
 */
export function syncApply<T extends { put: Project[]; remove: string[] }>(
  ctx: ProjectContext,
  plan: (stored: Project[], open: Set<string>, unsynced: Set<string>, ownTitle: (p: Project) => string) => T,
): Promise<T> {
  return ctx.serial(async () => {
    const { assignments, defs, projects } = await resolve(ctx, await ctx.deps.port.snapshot());
    const defOf = new Map(defs.map((d) => [d.recipeId, d]));
    const open = new Set([...assignments.values()].map((a) => a.projectId));
    const prefixes = openPrefixes(projects, open);
    // A project's own group title, as its card names it (a Manual one: its name): its saved tabs carry it (toSynced).
    const ownTitle = (p: Project): string => {
      const def = defOf.get(p.recipeId);
      return def ? projectGroupTitle(def, p, prefixes) : (p.name ?? p.key);
    };
    const r = plan(await ctx.deps.store.list(), open, await ctx.deps.store.unreadableSaved(), ownTitle);
    if (r.put.length) await ctx.deps.store.put(...r.put);
    if (r.remove.length) await ctx.deps.store.remove(...r.remove);
    if (r.put.length || r.remove.length) ctx.deps.schedule?.('project');
    return r;
  });
}

/** Keep (M4 T7): a kept project is never pruned and is synced (D2). A closed project can be kept too. */
export function setKeep(ctx: ProjectContext, projectId: string, keep: boolean): Promise<void> {
  return ctx.serial(async () => {
    const p = (await ctx.deps.store.list()).find((x) => x.id === projectId);
    if (!p) throw new Error('unknown project');
    if (keep) p.keep = true;
    else delete p.keep;
    p.updatedAt = ctx.now();
    await ctx.deps.store.put(p);
  });
}

/**
 * Keep on a Done prompt (#195), the card's or the popup Finished tab's: keeps the project (setKeep) and dismisses its
 * prompt in both places for this browser session, until fresh data says it is not done (reopened).
 */
export async function keepDone(ctx: ProjectContext, projectId: string): Promise<void> {
  await setKeep(ctx, projectId, true);
  await ctx.done.keep(projectId);
}

/**
 * Archive (M4 T9) a project with nothing open (a saved one, or one closed by Close group): it then takes no tab, is
 * not in the popup and is never pruned. A closed one loses its undo (archiving is a later, deliberate choice). Refused
 * while tabs of it are open: Close and archive closes them. A user action, so it applies under global dry run (M4-R11).
 */
export function archive(ctx: ProjectContext, projectId: string): Promise<void> {
  return ctx.serial(async () => {
    const snap = await ctx.deps.port.snapshot();
    const { assignments } = await resolve(ctx, snap);
    const p = (await ctx.deps.store.list()).find((x) => x.id === projectId);
    if (!p) throw new Error('unknown project');
    if ([...assignments.values()].some((a) => a.projectId === projectId))
      throw new Error("Close the project's tabs first.");
    if (isArchived(p)) return;
    revive(p);
    p.archivedAt = ctx.now();
    p.updatedAt = ctx.now();
    await ctx.deps.store.put(p);
    ctx.deps.schedule?.('project');
  });
}

/**
 * Close and archive (M4 T9, offered when its Jira ticket is Done by fresh data, M3-R90): Close and save, then archive.
 * Protected tabs stay open (and in the saved list) but leave the project. The undo of its closes brings it back,
 * unarchived (onUndo). Applies under global dry run, as closeAndSave does.
 */
export function closeAndArchive(
  ctx: ProjectContext,
  projectId: string,
): Promise<{ closed: number; skipped: number; ids: string[] }> {
  return ctx.serial(async () => {
    const r = await close(ctx, projectId, true);
    const p = (await ctx.deps.store.list()).find((x) => x.id === projectId);
    if (!p) return r;
    delete p.closedAt; // archived, not a tombstone: kept and listed; closedIds stay for undo
    if (r.ids.length > 0) p.closedIds = r.ids;
    p.archivedAt = ctx.now();
    p.updatedAt = ctx.now();
    await ctx.deps.store.put(p);
    ctx.deps.schedule?.('project');
    return r;
  });
}

/** Unarchive (M4 T9): back among the saved projects; tabs a rule assigns its key to join it on the next pass. */
export function unarchive(ctx: ProjectContext, projectId: string): Promise<void> {
  return ctx.serial(async () => {
    const p = (await ctx.deps.store.list()).find((x) => x.id === projectId);
    if (!p) throw new Error('unknown project');
    if (!isArchived(p)) return;
    delete p.archivedAt;
    delete p.closedIds;
    p.updatedAt = ctx.now();
    await ctx.deps.store.put(p);
    ctx.deps.schedule?.('project');
  });
}

/** Delete (M4 T9): forgets the project for good (the UI asks first, M4-R9). Refused while tabs of it are open. */
export function remove(ctx: ProjectContext, projectId: string): Promise<void> {
  return ctx.serial(async () => {
    const snap = await ctx.deps.port.snapshot();
    const { assignments } = await resolve(ctx, snap);
    if (!(await ctx.deps.store.list()).some((x) => x.id === projectId)) throw new Error('unknown project');
    if ([...assignments.values()].some((a) => a.projectId === projectId))
      throw new Error("Close the project's tabs first.");
    await ctx.deps.store.remove(projectId);
    ctx.deps.schedule?.('project');
  });
}
