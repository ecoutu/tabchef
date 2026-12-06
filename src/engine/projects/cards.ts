// Projects: what the UI reads: the open projects' cards, one project's home page and the done projects. Ticket status
// and linked PRs come from the SourceService's public API only (M3-R68); linked PRs are refreshed at most every
// LINKED_REFRESH_MS per project.
import { linkedSearchKeys } from '../../core/projects/linked-keys';
import { projectGroupTitle } from '../../core/projects/resolve';
import { parseIssueKey } from '../../core/keys/github-issue';
import type { Program } from '../../core/lang/types';
import type { DoneProject, Project, ProjectCardData, ProjectDef, ProjectHomeData } from '../../core/projects/types';
import type { Lookup } from '../../core/sources/hierarchy';
import type { GithubIssueInfo, JiraIssue, PrInfo, PrState, SourceEntry } from '../../core/sources/types';
import type { Snapshot, TabSnap } from '../../core/types';
import type { ProjectContext, Resolved } from './context';
import { isJiraTicketPage } from '../../core/url/jira-ticket';
import { hostOf, isArchived, isObj, LINKED_REFRESH_MS, norm, openPrefixes, prTitleOf, strings, tabBarOrder, ticketSites, urlOf } from './helpers';
import { resolve } from './resolve';

const PILLS = new Set<PrState>(['open', 'draft', 'merged', 'closed']);
const CATEGORIES = new Set(['new', 'indeterminate', 'done']);
const PR_OWNER = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/[A-Za-z0-9_.-]+\/pull\/\d+/;

/**
 * Open projects for the popup / side panel (`projects.list`). Membership is read under the queue, ticket status and
 * linked PRs are fetched outside it (a reconcile never waits on the network), then written under it again.
 */
export async function cards(ctx: ProjectContext): Promise<ProjectCardData[]> {
  const since = ctx.done.generation(); // a project dropped while this listing runs is not listed again (R5-M1)
  const { cards } = await collect(ctx);
  // #195: the done ones feed the Finished tab; a Done prompt answered Keep is not shown again.
  const kept = await ctx.done.noteListing(cards, since);
  return cards.map((c) => (c.done && kept.has(c.id) ? { ...c, doneKept: true as const } : c));
}

/**
 * One open project's home page (`projects.home`, M4 T4): its card, through cards()' path for that project alone, plus
 * its groups in tab-bar order, its settings and its recipe's name. A kept or saved project with no open tab (M4 T7)
 * has its stored card data, no tabs and no groups. Undefined when it is unknown, or closed or without tabs and neither
 * kept nor saved.
 */
export async function home(ctx: ProjectContext, id: string): Promise<ProjectHomeData | undefined> {
  const { cards, snap, open, defOf, held } = await collect(ctx, id);
  const card = cards[0];
  if (!card) return restingHome(ctx, id, defOf, held.get(id)?.length ?? 0);
  const def = defOf.get(open[0]?.recipeId ?? '');
  if (!def) return undefined;
  const members = new Set(card.tabs.map((t) => t.tabId));
  // Tabs in tab-bar order, so each group (window + Chrome group; -1: not in one) is first seen at its lowest index.
  const byGroup = new Map<string, TabSnap[]>();
  for (const t of tabBarOrder(snap, snap.tabs.filter((x) => members.has(x.id)))) {
    const k = `${t.windowId}:${t.groupId}`;
    byGroup.set(k, [...(byGroup.get(k) ?? []), t]);
  }
  const groups = [...byGroup.values()].map((ts): ProjectHomeData['groups'][number] => {
    const g = ts[0]!.groupId === -1 ? undefined : snap.groups.find((x) => x.id === ts[0]!.groupId);
    return { title: g?.title ?? '', color: g?.color ?? 'grey', windowId: ts[0]!.windowId, tabIds: ts.map((t) => t.id) };
  });
  return { ...card, groups, ...(await homeOf(ctx, def)), ...kept(open[0]!) };
}

/** #195: the projects Done by fresh data at the last listing, still open and not kept: the Finished tab's rows. */
export function doneProjects(ctx: ProjectContext): Promise<DoneProject[]> {
  return ctx.done.list();
}

/**
 * The Project home of a kept, saved or archived (M4 T9, with its `held` tabs) project with no open tab (M4 T7):
 * stored data, no tabs, no groups. With its recipe off (or gone) it still has one, from what is stored: titled by its
 * name else its key, no settings, `recipeOff` (it can be deleted or unarchived, not reopened).
 */
async function restingHome(ctx: ProjectContext, id: string, defOf: Map<string, ProjectDef>, held: number): Promise<ProjectHomeData | undefined> {
  const p = (await ctx.deps.store.list()).find((x) => x.id === id);
  if (!p || !(p.keep || p.saved || isArchived(p))) return undefined;
  const def = defOf.get(p.recipeId);
  const recipe = def
    ? await homeOf(ctx, def)
    : { recipeName: (await ctx.deps.recipeName?.(p.recipeId)) ?? p.recipeId, recipeOff: true as const, recipeId: p.recipeId };
  return {
    id: p.id, key: p.key, title: def ? projectGroupTitle(def, p) : (p.name ?? p.key), ...(p.summary !== undefined && { summary: p.summary }), ...prTitleOf(p),
    ...(p.status && { status: p.status }), done: false, tabs: [], linked: p.linked, groups: [], ...recipe, ...kept(p),
    ...(isArchived(p) && { archivedAt: p.archivedAt, held }),
  };
}

async function homeOf(ctx: ProjectContext, def: ProjectDef): Promise<Pick<ProjectHomeData, 'settings' | 'recipeName'>> {
  const { container, placement, join, onOpenElsewhere, onSwitchAway } = def;
  const recipeName = (await ctx.deps.recipeName?.(def.recipeId)) ?? def.recipeId;
  return { settings: { container, placement, join, onOpenElsewhere, onSwitchAway }, recipeName };
}

/**
 * The cards of the open projects (`only`: of that project alone, so only its ticket and linked PRs are fetched), with
 * the snapshot and the plan they were built from.
 */
async function collect(ctx: ProjectContext, only?: string): Promise<{ cards: ProjectCardData[]; snap: Snapshot; open: Project[]; defOf: Map<string, ProjectDef>; held: Map<string, number[]> }> {
  const plan = await ctx.serial(async () => {
    const snap = await ctx.deps.port.snapshot();
    const { program, defs, projects, assignments, held, rootOf } = await resolve(ctx, snap);
    const tabsOf = new Map<string, TabSnap[]>();
    for (const t of snap.tabs) {
      const id = assignments.get(t.id)?.projectId;
      if (id !== undefined) tabsOf.set(id, [...(tabsOf.get(id) ?? []), t]);
    }
    const defOf = new Map(defs.map((d) => [d.recipeId, d]));
    const open = projects.filter((p) => (only === undefined || p.id === only) && tabsOf.has(p.id) && defOf.has(p.recipeId));
    // Titled as the planner titles their groups: against every open project, not only the one asked for.
    const prefixes = openPrefixes(projects, new Set(tabsOf.keys()));
    // Jira epic grouping: the own keys of the tickets and PRs that rolled up into each project (its linked PR search keys).
    const ownKeys = new Map<string, string[]>();
    for (const a of assignments.values()) if (a.ownKey !== undefined) ownKeys.set(a.projectId, [...(ownKeys.get(a.projectId) ?? []), a.ownKey]);
    // Tabs that rolled up from another key: their page's status is their own ticket's, never the project's.
    const rolled = new Set([...assignments].flatMap(([tabId, a]) => (a.ownKey !== undefined ? [tabId] : [])));
    return { snap, program, defOf, tabsOf, sites: ticketSites(program, snap, assignments), open, held, prefixes, ownKeys, rolled, rootOf };
  });
  const { snap, program, defOf, tabsOf, sites, open, held, prefixes, ownKeys, rolled, rootOf } = plan;
  if (open.length === 0) return { cards: [], snap, open, defOf, held };
  const now = ctx.now();
  // One GitHub issue lookup per pass: the cards' status and the linked PRs both read it.
  const gh = fetchGhIssues(ctx, open);
  // The epic check (EG-R12) may wait for this pass's Jira lookup: it alone caches an epic with no tab open.
  const jira = fetchIssues(ctx, open, tabsOf, sites);
  const [{ linked, unsearched }, { issues, asked }, ghIssues] = await Promise.all([
    fetchLinked(ctx, program, open, tabsOf, ownKeys, rootOf, now, gh, jira), jira, gh,
  ]);
  return ctx.serial(async () => {
    const current = new Map((await ctx.deps.store.list()).map((p) => [p.id, p]));
    const factsOf = (t: TabSnap): SourceEntry<Record<string, unknown>>[] => Object.values(ctx.deps.sources.factsFor(t.id, urlOf(t)) ?? {});
    const changed: Project[] = [];
    let renamed = false;
    const cards = open.flatMap((o): ProjectCardData[] => {
      const p = current.get(o.id);
      if (!p) return []; // removed meanwhile (or never stored: global dry run)
      const tabs = tabsOf.get(p.id)!;
      const before = JSON.stringify(p);
      const l = linked.get(p.id);
      // A fetch started before the stored one is older: it never overwrites newer linked PRs. A merge or a Restore
      // since the plan changed the keys searched (and cleared linkedFetchedAt): this answer is for the old set, so
      // it is dropped and the next pass searches the current one.
      const sameKeys = (o.linkedKeys ?? []).join('\n') === (p.linkedKeys ?? []).join('\n');
      if (l && sameKeys && !(p.linkedFetchedAt !== undefined && p.linkedFetchedAt > now)) {
        p.linkedFetchedAt = now;
        // A partial answer (some keys unanswered: a failed batch, the error hold, GitHub signed out) never drops a PR.
        if (l.prs) {
          const prs = l.prs.map((x) => ({ url: x.url, title: x.title ?? x.url, state: x.state }));
          p.linked = l.partial ? [...prs, ...p.linked.filter((x) => !prs.some((y) => y.url === x.url))] : prs;
        }
        if (l.members.length > 1) p.linkedKeys = l.members;
        else delete p.linkedKeys;
      }
      const issue = asked.has(p.id) ? issues.get(p.key) : ghIssues.get(p.key);
      // A fresh lookup (via api or page, not stale) keeps the summary current when the ticket is renamed; a stale or
      // unread one only fills a missing summary. Not a user change, so no updatedAt bump (M4-R31). A `{summary}`
      // group title follows on the next pass, through the reconciler's rename (M3-R41).
      const summary = issue?.data?.summary?.trim() ? issue.data.summary : undefined;
      const fresh = issue !== undefined && !issue.stale && (issue.via === 'api' || issue.via === 'page');
      if (summary !== undefined && summary !== p.summary && (fresh || p.summary === undefined)) { p.summary = summary; renamed = true; }
      // M3-R90: the status shown may be last known (a stale entry, else the stored one), but only a fresh entry
      // (via api or page, not stale) says Done: stale or unknown data never drives the close prompt. A rolled-up
      // tab's page is another ticket's, so an epic's status is the epic's lookup's, else the stored one.
      const src = [issue, ...tabs.filter((t) => !rolled.has(t.id)).flatMap(factsOf)].find((e) => e && statusOf(e.data, e.via));
      const status = (src && statusOf(src.data, src.via)) ?? p.status;
      const done = src !== undefined && !src.stale && status?.category === 'done';
      if (status) p.status = status;
      if (JSON.stringify(p) !== before) changed.push(p);
      const openUrls = new Set(tabs.map((t) => norm(program, urlOf(t))));
      return [{
        id: p.id, key: p.key, title: projectGroupTitle(defOf.get(p.recipeId)!, p, prefixes), ...(p.summary !== undefined && { summary: p.summary }), ...prTitleOf(p),
        ...(status && { status }), done, ...(p.keep && { keep: true }), ...(unsearched.has(p.id) && { unsearched: unsearched.get(p.id) }),
        tabs: tabs.map((t) => {
          const pr = factsOf(t).find((e) => PILLS.has(e.data?.state as PrState));
          return {
            tabId: t.id, windowId: t.windowId, title: t.title, url: urlOf(t),
            ...(t.favIconUrl !== undefined && { favIconUrl: t.favIconUrl }), ...(t.lastAccessed !== undefined && { lastAccessed: t.lastAccessed }),
            ...(pr && { pill: pr.data!.state as PrState }), ...(pr?.stale && { stale: true }),
          };
        }),
        linked: p.linked.filter((x) => !openUrls.has(norm(program, x.url))),
      }];
    });
    if (changed.length) await ctx.deps.store.put(...changed);
    if (renamed) ctx.deps.schedule?.('project'); // a group titled with the summary takes the new one
    return { cards, snap, open, defOf, held };
  });
}

/**
 * Ticket status through SourceService.issues for the Jira projects (not GitHub issue keys) on the Jira connection's site only (M3-R110): a ticket
 * tab (its ticket page) on that site, else the project's ticket site (stored, else its ticket tab's now) is it, or
 * none is known (a PR-only project). Any other page of that site (a dashboard) says nothing about the ticket. A
 * same-key ticket on another site is another issue: its status comes from its own tab's page.
 */
async function fetchIssues(ctx: ProjectContext, open: Project[], tabsOf: Map<string, TabSnap[]>, sites: Map<string, string>): Promise<{ issues: Map<string, SourceEntry<JiraIssue>>; asked: Set<string> }> {
  const site = await ctx.deps.sources.jiraSite();
  const on = site === undefined ? [] : open.filter((p) => !parseIssueKey(p.key)).filter((p) => tabsOf.get(p.id)!.some((t) => hostOf(urlOf(t)) === site && isJiraTicketPage(urlOf(t), p.key)) || (p.site ?? sites.get(p.id) ?? site) === site);
  const issues = on.length ? await ctx.deps.sources.issues(on.map((p) => p.key)) : new Map<string, SourceEntry<JiraIssue>>();
  return { issues, asked: new Set(on.map((p) => p.id)) };
}

/** The GitHub issue (summary, status, linked PRs) of each open project whose key is one (`owner/repo#N`). */
async function fetchGhIssues(ctx: ProjectContext, open: Project[]): Promise<Map<string, SourceEntry<GithubIssueInfo>>> {
  const keys = open.filter((p) => parseIssueKey(p.key)).map((p) => p.key);
  return keys.length ? ctx.deps.sources.githubIssues(keys) : new Map();
}

/**
 * Linked PRs of projects not searched for LINKED_REFRESH_MS, through SourceService.linkedFor: in the orgs of the
 * project's open PR tabs plus its recipe's `githubOrgs`; a GitHub issue project's (`owner/repo#N`) from its issue's
 * `linkedPrs` in `ghIssues` (the pass's fetchGhIssues). Every searched project is returned (`prs` undefined: no results
 * known, the previous list stays), so the 15-minute cap holds for keys without results too.
 * Jira epic grouping: a project of a recipe that rolls keys up is searched by its key, the own keys of its member
 * tickets and PRs (`ownKeys`) and the keys last searched (`linkedKeys`), which stay once a member's tab closes
 * (R2-CR-I2), unless the cached walk of a project that is its own root (`rootOf`) now ends at another root: that key
 * leaves (R5-KEYSGROW) unless a member tab still holds it as its own key, and its PRs with the next complete answer. Its PRs the union found for them (deduped by URL). A
 * key set that is not within the one last searched, or that lost a key, is searched again before LINKED_REFRESH_MS. `keys`: the keys searched; `partial`: some of them had no results known
 * (R3-PARTIAL), so the stored PRs stay alongside the new ones. `members`: those keys without the tree's (the next
 * `linkedKeys`: a tree child is not sticky, so a done one leaves the search).
 * #324: an epic's project of a recipe that rolls keys up (its key's cached issue is an epic, EG-R12) also searches the open tickets of its tree
 * (SourceService.epicTree), within LINKED_KEY_CAP keys (linkedSearchKeys); `unsearched`: per such project, how many
 * keys the cap left out (only above 0), on every pass, searched or not. Without a tree (no connection, not fetched
 * yet, failed) it searches its member keys alone, uncapped, as before.
 */
async function fetchLinked(ctx: ProjectContext, program: Program, open: Project[], tabsOf: Map<string, TabSnap[]>, ownKeys: Map<string, string[]>,
  rootOf: Resolved['rootOf'], now: number, ghIssueEntries: Promise<Map<string, SourceEntry<GithubIssueInfo>>>,
  jiraIssues: Promise<unknown>): Promise<{ linked: Map<string, Linked>; unsearched: Map<string, number> }> {
  const byOrgs = new Map<string, { p: Project; keys: string[]; members: string[] }[]>();
  const unsearched = new Map<string, number>();
  const rolls = open.filter((p) => program.rollUp?.[p.recipeId] && !parseIssueKey(p.key));
  let hierarchy = rolls.length ? await ctx.deps.sources.jiraHierarchy() : undefined;
  // EG-R12: the walk stops at an epic from its child's answer, so an epic with no tab open has no entry of its own
  // until this pass's issue lookup (fetchIssues) caches it: a key without an answer waits for that lookup, which
  // costs no request of its own, rather than searching without its tree and holding that for LINKED_REFRESH_MS.
  if (hierarchy && rolls.some((p) => hierarchy!.jiraIssue(p.key).state !== 'answered')) {
    await jiraIssues;
    hierarchy = await ctx.deps.sources.jiraHierarchy();
  }
  const ghIssues: Project[] = [];
  for (const p of open) {
    // A restored story (noRollUp) or a project whose own walk is unknown keeps every key.
    const ours = rootOf?.(p.recipeId, p.key) === p.key;
    const own = ownKeys.get(p.id) ?? [];
    // A member tab's own key stays (a fallback keep, EG-R62): it is searched anyway, so dropping it here would read as
    // a lost key on every pass and skip the 15-minute cap (R10-WRITELOOP).
    const kept = (p.linkedKeys ?? []).filter((k) => {
      const r = ours ? rootOf!(p.recipeId, k) : undefined;
      return k === p.key || own.includes(k) || r === undefined || r === p.key;
    });
    const rollsUp = program.rollUp?.[p.recipeId] !== undefined;
    const members = rollsUp ? [...new Set([p.key, ...kept, ...own])] : [p.key];
    const tree = rollsUp && hierarchy && !parseIssueKey(p.key) && isEpic(hierarchy.jiraIssue(p.key)) ? await ctx.deps.sources.epicTree?.(p.key) : undefined;
    const pick = tree && linkedSearchKeys(p.key, [...new Set([...own, ...kept])], tree);
    if (pick && pick.unsearched > 0) unsearched.set(p.id, pick.unsearched);
    const searched = new Set(p.linkedKeys ?? [p.key]);
    if (p.linkedFetchedAt !== undefined && now - p.linkedFetchedAt < LINKED_REFRESH_MS && members.every((k) => searched.has(k))
      && kept.length === (p.linkedKeys?.length ?? 0)) continue;
    if (parseIssueKey(p.key)) { ghIssues.push(p); continue; }
    const orgs = [...tabsOf.get(p.id)!.flatMap((t) => PR_OWNER.exec(urlOf(t))?.[1] ?? []), ...strings(program.params?.[p.recipeId]?.githubOrgs)];
    const k = [...new Set(orgs.map((o) => o.toLowerCase()))].sort().join(',');
    byOrgs.set(k, [...(byOrgs.get(k) ?? []), { p, keys: pick?.keys ?? members, members }]);
  }
  const out = new Map<string, Linked>();
  for (const [k, ps] of byOrgs) {
    const found = await ctx.deps.sources.linkedFor([...new Set(ps.flatMap((x) => x.keys))], k ? k.split(',') : []);
    for (const { p, keys, members } of ps) {
      const known = keys.filter((x) => found.has(x));
      const prs = [...new Map(known.flatMap((x) => found.get(x)!).map((pr) => [pr.url, pr])).values()];
      out.set(p.id, { keys, members, ...(known.length > 0 && { prs }), ...(known.length > 0 && known.length < keys.length && { partial: true }) });
    }
  }
  // A GitHub issue's linked PRs are the ones GitHub links to it (closing references), not a key search.
  if (ghIssues.length) {
    const found = await ghIssueEntries;
    for (const p of ghIssues) {
      const prs = found.get(p.key)?.data?.linkedPrs;
      out.set(p.id, { keys: [p.key], members: [p.key], ...(prs && { prs }) });
    }
  }
  return { linked: out, unsearched };
}

/** One project's linked-PR search (fetchLinked). */
interface Linked { prs?: PrInfo[]; keys: string[]; members: string[]; partial?: true }

/** EG-R12: the lookup answers with an epic (hierarchy level 1 or above): only then is its tree fetched. */
const isEpic = (l: Lookup<JiraIssue>): boolean => l.state === 'answered' && (l.data.level ?? -1) >= 1;

/** A project's Keep and saved tab list, as the Project home shows them (M4 T7). */
function kept(p: Project): Pick<ProjectHomeData, 'keep' | 'saved'> {
  return { ...(p.keep && { keep: true }), ...(p.saved && { saved: p.saved }) };
}

/** A Jira status from source data (`status` + `statusCategory`), or undefined when either is missing. */
function statusOf(data: unknown, via: SourceEntry['via'] | undefined): Project['status'] {
  if (!isObj(data) || typeof data.status !== 'string' || !CATEGORIES.has(data.statusCategory as string) || (via !== 'api' && via !== 'page')) return undefined;
  return { name: data.status, category: data.statusCategory as 'new' | 'indeterminate' | 'done', via };
}
