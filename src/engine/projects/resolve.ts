// Projects: which tab is in which project, resolved each reconcile pass (T14's pure resolveProjects + projectTargets,
// planned as PlanContext.overrides, M3-R66), with the sticky membership and the saved tab lists the pass maintains.
import { liveProgram } from '../../core/lang/dry-run';
import { keyOf } from '../../core/projects/url-key';
import { projectGroupTitle, projectTargets, resolveProjects, type ResolveResult, type StickyMap } from '../../core/projects/resolve';
import { parseIssueKey } from '../../core/keys/github-issue';
import type { GroupTarget } from '../../core/group/evaluate';
import type { Program, TabFacts } from '../../core/lang/types';
import type { ResolveInput } from '../../core/projects/resolve';
import type { Project, ProjectAssignment } from '../../core/projects/types';
import type { Snapshot } from '../../core/types';
import { log, type ProjectContext, type Resolved } from './context';
import { isArchived, isObj, isTomb, LAST_MEMBERS_KEY, norm, openPrefixes, revive, setTabIds, strings, ticketSites, urlOf } from './helpers';
import { dropStaleIds } from './repair';
import { mergePass } from './merge-pass';
import { afterPass, rollUpInput } from './roll-up';
import { growFrozen, refreshSaved, savedShape, savedTabs } from './saved-list';

/**
 * `held`: projectId → archived tabs (holdArchived). `heldTabIds`: the tab ids manual entries of every stored project hold,
 * tombstoned and archived ones included (resolveProjects' heldTabIds, M4-R58).
 */
type Run = ResolveResult & { held: Map<string, number[]>; heldTabIds: ReadonlySet<number>; rootOf?: Resolved['rootOf'] };
/**
 * `r` without the archived projects `archived` (M4 T9): resolveProjects created a copy of one whose key a rule assigned
 * (it was not given the archived ones); that copy, its tabs and their sticky entries are dropped, the tabs counted in
 * `held` (projectId → tab ids, "Archived: reopen?").
 */
function holdArchived(r: ResolveResult, archived: Set<string>): Omit<Run, 'heldTabIds'> {
  const held = new Map<string, number[]>();
  const assignments = new Map<number, ProjectAssignment>();
  for (const [tabId, a] of r.assignments) {
    if (archived.has(a.projectId)) held.set(a.projectId, [...(held.get(a.projectId) ?? []), tabId]);
    else assignments.set(tabId, a);
  }
  return {
    assignments, held,
    created: r.created.filter((p) => !archived.has(p.id)),
    summaries: new Map([...r.summaries].filter(([id]) => !archived.has(id))),
    sticky: new Map([...r.sticky].filter(([, x]) => !archived.has(x.projectId))),
    rebound: r.rebound, rollUpPending: r.rollUpPending, rollUpHeld: r.rollUpHeld,
  };
}
/**
 * The projects of a pass: the stored ones plus those resolveProjects created, where a created project whose key has a
 * tombstone is that stored record (`revived`, not yet revived), never the bare copy (live and preview agree on it).
 */
function withCreated(stored: Project[], r: ResolveResult): { projects: Project[]; created: Project[]; revived: Project[] } {
  const tombs = new Map(stored.filter(isTomb).map((p) => [p.id, p]));
  const revived = r.created.flatMap((c) => tombs.get(c.id) ?? []);
  const created = r.created.filter((c) => !tombs.has(c.id));
  return { projects: [...stored, ...created], created, revived };
}

/** The live planner overrides for this snapshot (Reconciler: PlanContext.overrides); dry-run rules fall through (R48). */
export function targets(ctx: ProjectContext, snap: Snapshot): Promise<Map<number, GroupTarget | null>> {
  return ctx.serial(async () => {
    const r = await resolve(ctx, snap);
    return projectTargets(r.assignments, r.projects, r.defs);
  });
}

/**
 * Side-effect free overrides of `program` (as given: the full Program for the dry-run pass, liveProgram for
 * previews): the stored projects and the current sticky map; nothing is stored, logged or persisted.
 */
export async function previewTargets(ctx: ProjectContext, snap: Snapshot, program: Program): Promise<Map<number, GroupTarget | null>> {
  const defs = program.projects ?? [];
  if (defs.length === 0) return new Map();
  const [st, stored] = await Promise.all([ctx.deps.state(), ctx.deps.store.list()]);
  // Epic roll-up from the cache as it is: no tab held, nothing queued.
  const r = run(ctx, snap, program, stored, st.projectTabs, await rollUpInput(ctx, program, snap, { hold: false }));
  return projectTargets(r.assignments, withCreated(stored, r).projects, defs);
}

/** chrome.tabs.TAB_ID_NONE: the walk of a key no tab asked for (a stored project's, Resolved.rootOf's). */
const NO_TAB = -1;
/**
 * resolveProjects over `program` with this service's facts and prefixes, archived projects held out (holdArchived), and
 * the epic roll-up `rollUp` (rollUpInput) when given, with its `rootOf`. Pure apart from reading facts (and the roll-up's
 * cache and hold).
 */
function run(ctx: ProjectContext, snap: Snapshot, program: Program, stored: Project[], sticky: StickyMap, rollUp?: ResolveInput['rollUp']): Run {
  const tabs = new Map(snap.tabs.map((t) => [t.id, t]));
  const archived = new Set(stored.filter(isArchived).map((p) => p.id));
  const storedExcluded = new Map(stored.filter((p) => (isTomb(p) || isArchived(p)) && p.excluded.length > 0).map((p) => [p.id, p.excluded]));
  const noRollUp = new Set(stored.filter((p) => p.noRollUp).map((p) => p.id));
  const heldTabIds = new Set(stored.flatMap((p) => p.manual.flatMap((m) => (m.tabId === undefined ? [] : [m.tabId]))));
  const r = holdArchived(resolveProjects({
    snap, program, now: ctx.now(), projects: stored.filter((p) => !isTomb(p) && !isArchived(p)), sticky, heldTabIds, archived, storedExcluded,
    // EG-R23: a restored merge's own key never rolls up, also once a rule revives its tombstone.
    noRollUp,
    ...(rollUp && { rollUp }),
    facts: (id): Partial<TabFacts> => {
      const t = tabs.get(id);
      const page = ctx.deps.facts.get(id);
      const source = t && ctx.deps.sources.factsFor(id, urlOf(t));
      return { ...(page && { page }), ...(source && { source }) };
    },
    allowPrefixes: (program.projects ?? []).flatMap((d) => strings(program.params?.[d.recipeId]?.projectPrefixes)),
    // A key the Jira API answered for (a status, or a key a merge or roll-up walked: linkedKeys) confirms its prefix
    // (Review Focus #5, R6-PREFIXPROOF); a GitHub issue key confirms none.
    knownPrefixes: new Set(stored.filter((p) => !parseIssueKey(p.key))
      .flatMap((p) => [...(p.status?.via === 'api' ? [p.key] : []), ...(p.linkedKeys ?? [])])
      .map((k) => k.slice(0, Math.max(0, k.lastIndexOf('-'))))),
  }), archived);
  const rootOf = rollUp && ((recipeId: string, key: string): string | undefined => {
    const ru = program.rollUp?.[recipeId];
    if (!ru) return undefined;
    const w = rollUp.walk({ kind: ru.kind, id: key }, ru.via, NO_TAB, (x) => noRollUp.has(`${recipeId}:${x.id}`));
    return 'root' in w ? w.root.id : undefined;
  });
  return { ...r, heldTabIds, ...(rootOf && { rootOf }) };
}

/**
 * Live membership for `snap` (dry-run rules fall through, R48): stores created projects (with their summary) and
 * their closed time, prunes stale projects once, persists the sticky map and logs each tab that joined by rules.
 * Under global dry run (R50) nothing is stored, persisted or logged.
 */
export async function resolve(ctx: ProjectContext, snap: Snapshot): Promise<Resolved> {
  const full = await ctx.deps.getProgram();
  const program = liveProgram(full);
  const defs = program.projects ?? [];
  // Before the no-projects return and under global dry run too: the ids are stale whatever the settings say.
  await dropStaleIds(ctx, snap, program);
  if (defs.length === 0) {
    ctx.rollUpHeld = new Set();
    ctx.lastOpen = new Set();
    await ctx.done.retain(ctx.lastOpen);
    ctx.deps.onProjectsChanged?.([]);
    return { program, defs, projects: [], assignments: new Map(), held: new Map(), heldTabIds: new Set() };
  }
  const [st, listed] = await Promise.all([ctx.deps.state(), ctx.deps.store.list()]);
  let stored = listed;
  const rollUp = await rollUpInput(ctx, program, snap, { hold: true });
  // Epic roll-up: stored projects whose key walks to another root join its project first (no tab: no off-site check),
  // so this pass's tabs and sticky entries already see the merged ones.
  const merges = rollUp && !full.dryRun
    ? await mergePass(ctx, program, stored, st, (ref, via, stop) => rollUp.walk(ref, via, NO_TAB, stop))
    : undefined;
  if (merges) stored = merges.projects;
  const r = run(ctx, snap, program, stored, st.projectTabs, rollUp);
  // The planner holds the tabs left waiting for their root (ProjectService.rollUpHeld); a tab that joined a project (or
  // an archived one holds out) waits no more. The pending lookups, of tabs and stored projects, are queued in one
  // batch, never awaited here.
  ctx.rollUpHeld = r.rollUpHeld;
  for (const id of [...r.assignments.keys(), ...[...r.held.values()].flat()]) ctx.deps.rollUpHold?.end(id);
  afterPass(ctx, new Set([...r.rollUpPending, ...(merges?.pending ?? [])]));
  // A rule assigning a tombstoned key again revives the stored project rather than replacing it.
  const pass = withCreated(stored, r);
  const { created, revived } = pass;
  let projects = pass.projects;
  const open = new Set([...r.assignments.values()].map((a) => a.projectId));
  if (!full.dryRun) {
    const changed = new Set<Project>([...created, ...revived]);
    for (const p of revived) { revive(p); p.updatedAt = ctx.now(); }
    if (revived.length) ctx.deps.schedule?.('project'); // its manual entries take their tabs in its group on the next pass
    // A manual entry whose own tab is gone took a tab in its project's group (a browser restart, #150): that tab is
    // its own now, so it stays a member once dragged out. Local state, like onReplaced, so updatedAt is not bumped
    // (M4-R31).
    const byIdNow = new Map(projects.map((p) => [p.id, p]));
    const moves = r.rebound.flatMap(({ projectId: id, index, tabId }) => { const p = byIdNow.get(id); return p ? [{ p, index, tabId }] : []; });
    for (const p of setTabIds(projects, moves)) changed.add(p);
    for (const p of projects) {
      const summary = r.summaries.get(p.id);
      if (summary !== undefined && p.summary === undefined) { p.summary = summary; changed.add(p); }
    }
    const sites = ticketSites(program, snap, r.assignments);
    for (const p of projects) {
      const site = sites.get(p.id);
      if (site !== undefined && p.site === undefined) { p.site = site; changed.add(p); }
    }
    // Every saved tab list follows its project's open tabs (M4 T7), so it keeps the list of the last pass that saw
    // tabs once the user closes them all. A saved URL leaves the list only when its tab was a member at the
    // previous pass and is gone now (M4-R21): one not seen open since the browser started (from a synced
    // copy, M4 T14) stays at its place, and a new member is added at its tab-bar place. A list frozen by
    // close-and-save (`closed`, M4-R14) only grows until the open tabs cover it again (reopen, a full undo, the user
    // reopening them by hand). A title-only change is not written. None of this bumps updatedAt (M4-R31): it is no
    // user change, and sync takes name, color and archivedAt from the newer copy by updatedAt. Likewise a saved URL
    // takes its open tab's group only when that tab's group changed since the previous pass; otherwise it keeps the
    // saved group (one synced from a device where the tab sits in another group), or two devices would rewrite it forever.
    // Saved URLs are told apart by keyOf (M4-R41), never by the dedupe key: each open member replaces at most one saved
    // entry, the one with its exact URL, else (a navigation, a redirect) the first unclaimed one with its dedupe key
    // whose own URL was a member at the previous pass (M4-R43). All exact matches are made first, so a dedupe-key match
    // never takes an entry another tab has exactly. A saved URL that shares a dedupe key with an open tab but was never
    // a member here (another thread of the page, synced) stays.
    const key = (u: string): string => norm(program, u);
    const membersOf = new Map<string, Set<number>>();
    for (const [tabId, a] of r.assignments) membersOf.set(a.projectId, (membersOf.get(a.projectId) ?? new Set()).add(tabId));
    const members = new Map([...membersOf].map(([id, tabIds]) => [id, savedTabs(snap, tabIds)]));
    const last = await previousMembers(ctx);
    for (const p of projects) {
      const tabs = members.get(p.id);
      if ((!p.keep && !p.saved) || isTomb(p) || !tabs) continue;
      const openKeys = new Set(tabs.map((t) => key(t.url)));
      if (p.saved?.closed) {
        if (p.saved.tabs.some((t) => !openKeys.has(key(t.url)))) {
          // M4-R14: frozen while the open tabs do not cover the list: it only grows.
          const grown = growFrozen(p.saved.tabs, tabs, key);
          if (grown.length > p.saved.tabs.length) {
            p.saved = { tabs: grown, at: ctx.now(), closed: true };
            changed.add(p);
          }
          continue;
        }
        delete p.saved.closed;
        changed.add(p);
      }
      const next = refreshSaved(p.saved?.tabs ?? [], tabs, last.get(p.id), key);
      if (p.saved && savedShape(next) === savedShape(p.saved.tabs)) continue;
      p.saved = { tabs: next, at: ctx.now() };
      changed.add(p);
    }
    await storeMembers(ctx, new Map([...members].map(([id, tabs]) => [id, new Map(tabs.map((t) => [keyOf(t.url), t.group ?? '']))])));
    const removed = await ctx.clock.closedTime(snap, projects, open, changed);
    projects = projects.filter((p) => !removed.includes(p.id));
    if (changed.size) await ctx.deps.store.put(...[...changed].filter((p) => !removed.includes(p.id)));
    if (removed.length) await ctx.deps.store.remove(...removed);
    const byId = new Map(projects.map((p) => [p.id, p]));
    for (const [tabId, s] of r.sticky) {
      if (st.projectTabs.get(tabId)?.projectId === s.projectId) continue;
      const name = program.rules.find((x) => x.key === s.ruleKey)?.rule.name || s.ruleKey;
      log(ctx, tabId, `Joined ${byId.get(s.projectId)?.key ?? s.projectId} by rule ${name}`, s.ruleKey);
    }
    st.projectTabs = r.sticky;
  }
  const defOf = new Map(defs.map((d) => [d.recipeId, d]));
  ctx.lastOpen = open;
  await ctx.done.retain(open); // a project with no open tab leaves the Finished tab (#195)
  // Under global dry run only stored projects are listed: addTab takes no unstored one.
  // Tombstones are never offered (addTab rejects them); under dry run none was revived.
  const prefixes = openPrefixes(projects, open);
  ctx.deps.onProjectsChanged?.((full.dryRun ? stored.filter((p) => !isTomb(p)) : projects).flatMap((p) => {
    const def = defOf.get(p.recipeId);
    return def && open.has(p.id) ? [{ id: p.id, title: projectGroupTitle(def, p, prefixes) }] : [];
  }));
  return { program, defs, projects, assignments: r.assignments, held: r.held, heldTabIds: r.heldTabIds, ...(r.rootOf && { rootOf: r.rootOf }) };
}

/** lastMembers, read once per worker from storage.session (I3: an MV3 worker sleeps after any idle stretch). */
export async function previousMembers(ctx: ProjectContext): Promise<Map<string, Map<string, string>>> {
  if (ctx.membersRead || !ctx.deps.session) return ctx.lastMembers;
  ctx.membersRead = true;
  try {
    const v = await ctx.deps.session.get(LAST_MEMBERS_KEY);
    if (isObj(v)) {
      ctx.lastMembers = new Map(Object.entries(v).filter((e): e is [string, Record<string, unknown>] => isObj(e[1]))
        .map(([id, m]) => [id, new Map(Object.entries(m).filter((e): e is [string, string] => typeof e[1] === 'string'))]));
    }
  } catch (e) {
    console.warn('[tabchef] project members read failed', e);
  }
  return ctx.lastMembers;
}

async function storeMembers(ctx: ProjectContext, next: Map<string, Map<string, string>>): Promise<void> {
  const json = (m: Map<string, Map<string, string>>) => Object.fromEntries([...m].map(([id, x]) => [id, Object.fromEntries(x)]));
  const changed = JSON.stringify(json(next)) !== JSON.stringify(json(ctx.lastMembers));
  ctx.lastMembers = next;
  if (changed) await ctx.deps.session?.set(LAST_MEMBERS_KEY, json(next)).catch((e: unknown) => console.warn('[tabchef] project members write failed', e));
}
