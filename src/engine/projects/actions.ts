// Projects: the user's actions that make a project or change its tabs: create, save a group, start, add / remove a
// tab, open a linked PR; and the lists that offer them (the "Add to project" submenu, "Save a group").
import { managedGroupIds } from '../../core/group/plan';
import { projectGroupTitle, projectTargets } from '../../core/projects/resolve';
import type { Program } from '../../core/lang/types';
import type { Project, ProjectDef } from '../../core/projects/types';
import type { GroupColor, GroupSnap, Snapshot } from '../../core/types';
import { log, type ProjectContext, type Resolved } from './context';
import { isArchived, isTomb, listedAs, MANUAL_RECIPE, norm, openPrefixes, revive, urlOf } from './helpers';
import { resolve } from './resolve';

/** The longest Manual project key: the R38 id pattern `^[a-z0-9][a-z0-9_-]{0,63}$`. */
const KEY_MAX = 64;
/**
 * A Manual project's key (M4 T6): the name's slug under the R38 id pattern. Accents are dropped, every other run of
 * characters becomes `-`; a name with no letter or digit left is `project`.
 */
function nameSlug(name: string): string {
  const s = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '');
  return s.slice(0, KEY_MAX).replace(/-+$/, '') || 'project';
}
/** `base`, else `base-2`, `base-3`, …, the first not in `taken`, shortened to fit KEY_MAX. */
function freeKey(base: string, taken: Set<string>): string {
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const k = `${base.slice(0, KEY_MAX - `-${n}`.length).replace(/-+$/, '')}-${n}`;
    if (!taken.has(k)) return k;
  }
}

/** Adds the tab to `p.manual` (out of every other project's), clears its exclusion and re-plans. */
export async function join(
  ctx: ProjectContext,
  program: Program,
  projects: Project[],
  p: Project,
  tabId: number,
  windowId: number,
  url: string,
): Promise<void> {
  const def = program.projects?.find((d) => d.recipeId === p.recipeId);
  if (!def?.join.includes('manual')) throw new Error('this project does not take tabs manually');
  const changed = projects.filter((q) => q !== p && q.manual.some((m) => m.tabId === tabId));
  for (const q of changed) {
    q.manual = q.manual.filter((m) => m.tabId !== tabId);
    q.updatedAt = ctx.now();
  }
  const key = norm(program, url);
  p.excluded = p.excluded.filter((u) => u !== key);
  // An entry is a saved page (M4-R61): the tab's entry at another page (it navigated) keeps its URL without the id, so
  // join never deletes one of the project's own pages; its entry at this page is replaced.
  p.manual = [
    ...p.manual.flatMap((m) =>
      m.tabId !== tabId ? [m] : norm(program, m.url) === key ? [] : [{ url: m.url, windowId: m.windowId }],
    ),
    { url, windowId, tabId },
  ];
  p.updatedAt = ctx.now();
  await ctx.deps.store.put(p, ...changed);
  log(ctx, tabId, `Joined ${p.key} manually`);
  ctx.deps.schedule?.('project');
}

async function project(
  ctx: ProjectContext,
  id: string,
): Promise<{ program: Program; projects: Project[]; p: Project }> {
  const [program, projects] = await Promise.all([ctx.deps.getProgram(), ctx.deps.store.list()]);
  // A kept project closed by Close and save is a tombstone (for undo) that stays listed: it takes tabs again.
  const p = projects.find((x) => x.id === id && (!isTomb(x) || x.keep === true));
  if (!p) throw new Error('unknown project');
  if (isArchived(p)) throw new Error('this project is archived');
  return { program, projects, p };
}

/**
 * The def of a recipe whose projects start on request (M4 T6). Throws when the recipe is off (or unknown), naming it
 * as the Recipes page does, or when its projects start by themselves.
 */
async function onRequest(ctx: ProjectContext, program: Program, recipeId: string): Promise<ProjectDef> {
  const def = program.projects?.find((d) => d.recipeId === recipeId);
  if (!def) throw new Error(`turn on the recipe ${(await ctx.deps.recipeName?.(recipeId)) ?? recipeId} first`);
  if (def.start !== 'on-request') throw new Error('this project starts by itself');
  return def;
}

/**
 * A new named project of an on-request recipe (M4 T6: Manual projects, `manual-project`), kept (`keep`), with
 * `tabIds` as its manual members (each leaves its previous project). A name its group would share is refused, so the
 * group never merges with another: the title of a project the Projects page lists (open, saved or archived; the
 * error names which) or of an open rule's group. This replaces M4-R12's `Name (2)`, which a project listed nowhere
 * also triggered: a project of that name listed nowhere (not kept, nothing open, not archived) is removed instead,
 * a tombstone too (its undo then reopens the tabs without the project). The key is the name's slug (`-2`, `-3`, …
 * when taken, by a closed project too). User-initiated, so it applies under global dry run too (R50), like addTab; the
 * dry-run reconciler then groups nothing. Returns the project id.
 */
export function create(ctx: ProjectContext, recipeId: string, name: string, tabIds: number[] = []): Promise<string> {
  return ctx.serial(() => createLocked(ctx, recipeId, name, tabIds));
}

/** `create`'s body, inside the queue. `existing`: a Chrome group the project adopts (M4 T8), see `saveGroup`. */
async function createLocked(
  ctx: ProjectContext,
  recipeId: string,
  name: string,
  tabIds: number[],
  existing?: GroupSnap,
): Promise<string> {
  {
    const title = name.trim();
    if (!title) throw new Error('a project needs a name');
    const program = await ctx.deps.getProgram();
    await onRequest(ctx, program, recipeId);
    const snap = await ctx.deps.port.snapshot();
    const tabs = tabIds.map((id) => {
      const t = snap.tabs.find((x) => x.id === id);
      if (!t) throw new Error('tab not found');
      return t;
    });
    // Projects by title as their groups show them (this pass's membership), and where the Projects page lists them.
    const open = await resolve(ctx, snap);
    const defOf = new Map(open.defs.map((d) => [d.recipeId, d]));
    const openIds = new Set([...open.assignments.values()].map((a) => a.projectId));
    const prefixes = openPrefixes(open.projects, openIds);
    const titleOf = (q: Project): string => {
      const def = defOf.get(q.recipeId);
      return def ? projectGroupTitle(def, q, prefixes) : (q.name ?? q.key);
    };
    const fix = existing ? 'Rename the group first, then save it.' : 'Open it, or pick another name.';
    const clash = open.projects.find((q) => listedAs(q, openIds) && titleOf(q) === title);
    if (clash) throw new Error(`A project named “${title}” already exists (${listedAs(clash, openIds)}). ${fix}`);
    const managed = await managedGroups(ctx, snap, open);
    if (snap.groups.some((g) => g.id !== existing?.id && g.title === title && managed.has(g.id))) {
      throw new Error(`A group named “${title}” is already open. ${existing ? fix : 'Pick another name.'}`);
    }
    const all = await ctx.deps.store.list();
    const hidden = new Set(all.filter((q) => !listedAs(q, openIds) && titleOf(q) === title).map((q) => q.id));
    if (hidden.size) await ctx.deps.store.remove(...hidden);
    const projects = all.filter((q) => !hidden.has(q.id));
    const key = freeKey(nameSlug(title), new Set(projects.filter((q) => q.recipeId === recipeId).map((q) => q.key)));
    const p: Project = {
      id: `${recipeId}:${key}`,
      recipeId,
      key,
      name: title,
      keep: true,
      ...(existing && { color: existing.color }),
      createdAt: ctx.now(),
      updatedAt: ctx.now(),
      manual: [],
      excluded: [],
      linked: [],
    };
    projects.push(p);
    if (tabs.length === 0) await ctx.deps.store.put(p);
    for (const t of tabs) await join(ctx, program, projects, p, t.id, t.windowId, urlOf(t));
    return p.id;
  }
}

/**
 * Saves a Chrome group as a kept Manual project (M4 T8): named after the group (an untitled group is refused, M4-R15), keeping the group's color (`Project.color`), with its tabs as manual members. Not regrouped, retitled or
 * recolored: a name create refuses (a listed project's or an open rule group's) is refused with a clear message. Refused too when a tab of the group already belongs to a project, when Tabchef
 * manages the group (a rule's, see managedGroups), or the Manual recipe is off. Applies under global dry run like create (M4-R11). Returns the project id.
 */
export function saveGroup(ctx: ProjectContext, groupId: number): Promise<string> {
  return ctx.serial(async () => {
    const snap = await ctx.deps.port.snapshot();
    const g = snap.groups.find((x) => x.id === groupId);
    const tabs = snap.tabs.filter((t) => t.groupId === groupId);
    if (!g || tabs.length === 0) throw new Error('group not found');
    if (!g.title) throw new Error('Name the group first, then save it.'); // M4-R15: saving would retitle it
    if (g.title !== g.title.trim()) throw new Error('Remove the spaces around the group name first, then save it.');
    const open = await resolve(ctx, snap);
    if (tabs.some((t) => open.assignments.has(t.id))) throw new Error('This group is already part of a project.');
    // A group named like an open project is the name clash createLocked reports, not a rule's group.
    const defOf = new Map(open.defs.map((d) => [d.recipeId, d]));
    const openIds = new Set([...open.assignments.values()].map((a) => a.projectId));
    const prefixes = openPrefixes(open.projects, openIds);
    const named = new Set(
      open.projects.flatMap((q) => {
        const d = defOf.get(q.recipeId);
        return d && openIds.has(q.id) ? [projectGroupTitle(d, q, prefixes)] : [];
      }),
    );
    if (!named.has(g.title) && (await managedGroups(ctx, snap, open)).has(groupId))
      throw new Error('This group is managed by a rule. Save one of your own groups.');
    return createLocked(
      ctx,
      MANUAL_RECIPE,
      g.title,
      tabs.map((t) => t.id),
      g,
    );
  });
}

/**
 * The groups Tabchef manages (a rule's or a project's target, or a title it created or adopted), as the planner sees
 * them this pass: saving one would hand a rule's group to a project.
 */
async function managedGroups(ctx: ProjectContext, snap: Snapshot, open: Resolved): Promise<Set<number>> {
  const st = await ctx.deps.state();
  return managedGroupIds(snap, open.program, {
    leaveAlone: st.leaveAlone,
    managedTitles: st.managedTitles,
    overrides: projectTargets(open.assignments, open.projects, open.defs),
  });
}

/**
 * The open groups no project or rule holds (M4 T8), in snapshot order, for the dashboard's "Save a group" list. Empty when
 * Manual projects are off (nothing could be saved). An untitled group has title '' (it cannot be saved, M4-R15).
 */
export function unmanagedGroups(
  ctx: ProjectContext,
): Promise<{ id: number; title: string; color: GroupColor; tabCount: number }[]> {
  return ctx.serial(async () => {
    if (!(await ctx.deps.getProgram()).projects?.some((d) => d.recipeId === MANUAL_RECIPE)) return [];
    const snap = await ctx.deps.port.snapshot();
    const open = await resolve(ctx, snap);
    const managed = await managedGroups(ctx, snap, open);
    return snap.groups.flatMap((g) => {
      const tabs = snap.tabs.filter((t) => t.groupId === g.id);
      if (tabs.length === 0 || managed.has(g.id) || tabs.some((t) => open.assignments.has(t.id))) return [];
      return [{ id: g.id, title: g.title, color: g.color, tabCount: tabs.length }];
    });
  });
}

/**
 * Starts the project `key` of a recipe with `start: 'on-request'` (M4 T6; the repo recipe, T17): stores it, so its
 * rules (`assignProject` without `create`) bring its tabs in; a closed one is revived. Already started: nothing
 * changes. User-initiated, so it applies under global dry run too (R50). Returns the project id.
 */
export function start(ctx: ProjectContext, recipeId: string, key: string): Promise<string> {
  return ctx.serial(async () => {
    const k = key.trim();
    if (!k) throw new Error('a project needs a key');
    const [program, projects] = await Promise.all([ctx.deps.getProgram(), ctx.deps.store.list()]);
    await onRequest(ctx, program, recipeId);
    const id = `${recipeId}:${k}`;
    const p = projects.find((x) => x.id === id);
    if (p && !isTomb(p)) return id;
    if (p) {
      revive(p);
      p.updatedAt = ctx.now();
    }
    await ctx.deps.store.put(
      p ?? { id, recipeId, key: k, createdAt: ctx.now(), updatedAt: ctx.now(), manual: [], excluded: [], linked: [] },
    );
    ctx.deps.schedule?.('project');
    return id;
  });
}

/**
 * The "Add to project" submenu: the projects the Projects page lists (open at the last pass, or kept; never archived
 * nor closed by Close group unless kept) whose recipe is on and takes tabs manually, in store order, each titled as
 * its group. So a kept project with no open tab is listed (closed by Close and save, created without tabs, synced from
 * another device), but not an unkept one (a ticket project whose tab was closed, stored until the prune).
 */
export function menuItems(ctx: ProjectContext): Promise<{ id: string; title: string }[]> {
  return ctx.serial(async () => {
    const [program, stored] = await Promise.all([ctx.deps.getProgram(), ctx.deps.store.list()]);
    const defOf = new Map((program.projects ?? []).map((d) => [d.recipeId, d]));
    const prefixes = openPrefixes(stored, ctx.lastOpen);
    return stored.flatMap((p) => {
      const def = defOf.get(p.recipeId);
      const listed = (ctx.lastOpen.has(p.id) || p.keep === true) && (!isTomb(p) || p.keep === true) && !isArchived(p);
      return def?.join.includes('manual') && listed ? [{ id: p.id, title: projectGroupTitle(def, p, prefixes) }] : [];
    });
  });
}

/** Manual membership: wins over rules and clears the tab's exclusion. A kept project closed by Close and save is revived. */
export function addTab(ctx: ProjectContext, tabId: number, projectId: string): Promise<void> {
  return ctx.serial(async () => {
    const t = (await ctx.deps.port.snapshot()).tabs.find((x) => x.id === tabId);
    if (!t) throw new Error('tab not found');
    const { program, projects, p } = await project(ctx, projectId);
    if (isTomb(p)) revive(p); // join stores it
    await join(ctx, program, projects, p, tabId, t.windowId, urlOf(t));
  });
}

/** Excludes the tab's URL from its project (the reconciler then ungroups it); it rejoins by rules once it navigates. */
export function removeTab(ctx: ProjectContext, tabId: number): Promise<void> {
  return ctx.serial(async () => {
    const snap = await ctx.deps.port.snapshot();
    const t = snap.tabs.find((x) => x.id === tabId);
    const { program, assignments, projects } = await resolve(ctx, snap);
    const p = projects.find((x) => x.id === assignments.get(tabId)?.projectId);
    if (!t || !p) return;
    const key = norm(program, urlOf(t));
    p.manual = p.manual.filter((m) => m.tabId !== tabId && norm(program, m.url) !== key);
    if (!p.excluded.includes(key)) p.excluded.push(key);
    // The user took this page out of the project: out of its saved list too, frozen or not (M4-R14).
    if (p.saved) p.saved = { ...p.saved, tabs: p.saved.tabs.filter((s) => norm(program, s.url) !== key) };
    p.updatedAt = ctx.now();
    (await ctx.deps.state()).projectTabs.delete(tabId);
    await ctx.deps.store.put(p);
    // A Manual-only project's group is not strict (a tab put into it stays), so the reconciler would leave this tab
    // there: ungroup it here (not under global dry run, R48).
    const def = program.projects?.find((d) => d.recipeId === p.recipeId);
    const manualOnly = def?.join.length === 1 && def.join[0] === 'manual';
    if (manualOnly && t.groupId !== -1 && !(await ctx.deps.getProgram()).dryRun)
      await ctx.deps.port.ungroup([tabId]).catch(() => undefined);
    log(ctx, tabId, `Removed from ${p.key} manually`, undefined, 'project-leave');
    ctx.deps.schedule?.('project');
  });
}

/** Opens one of the project's linked PRs in the background, in the project's window, as a manual member. */
export function openLinked(ctx: ProjectContext, projectId: string, url: string): Promise<number> {
  return ctx.serial(async () => {
    const snap = await ctx.deps.port.snapshot();
    const { program, assignments, projects } = await resolve(ctx, snap);
    const p = projects.find((x) => x.id === projectId);
    if (!p) throw new Error('unknown project');
    if (isArchived(p)) throw new Error('this project is archived');
    if (!p.linked.some((l) => l.url === url)) throw new Error('not a linked PR of this project');
    const windowId =
      snap.tabs.find((t) => assignments.get(t.id)?.projectId === projectId)?.windowId ?? p.manual.at(-1)?.windowId;
    const tabId = await ctx.deps.port.createTab({ url, active: false, ...(windowId !== undefined && { windowId }) });
    const at = windowId ?? (await ctx.deps.port.snapshot()).tabs.find((t) => t.id === tabId)?.windowId ?? -1;
    await join(ctx, program, projects, p, tabId, at, url);
    return tabId;
  });
}
