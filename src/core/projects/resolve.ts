// Project membership (M3 T14). Pure: which project each open tab belongs to, by manual membership, sticky membership
// and the `assignProject` candidates of the Program, plus the group targets the planner uses for them (M3-R43).
//
// Order per tab: manual > rules > sticky (same normalized URL). Rules: pass 1 settles tabs whose highest-priority
// candidate creates (Jira ticket tabs); pass 2 walks every other tab's candidates in priority order, and the first one
// that resolves wins. Sticky membership is only a fallback (#238): a sticky tab goes through the same passes with the
// candidates ranked before its sticky one, and stays when none resolves. A `create: false` candidate (a PR) resolves
// only into a project that exists (stored or created in pass 1/2) or whose key prefix is confirmed (`allowPrefixes` ∪
// `knownPrefixes`, Review Focus #5).
// Jira epic grouping: each candidate with a `rollUp` joins its root's project (projectKeyFor, roll-up.ts); its prefix is
// confirmed on its own key. One whose root is still pending joins its own key, or waits where it is (ungrouped, or
// in the group Chrome opened it in) while `rollUp.hold` lets it (`rollUpHeld`); a pending one that cannot resolve yet
// (no project, no create, prefix unconfirmed) still holds the tab when no other candidate resolves, so another group
// rule does not take it meanwhile (T9-I1b). A `create: false` candidate whose own key's prefix nothing vouches for (not
// confirmed, no Jira-keyed project or ticket tab of that prefix on the connection's site: another team's key in a PR
// title) is never walked, so it is never pending, looked up or held: it stays on its own key, as with the toggle off
// (R13-UNCONFIRMED, EG-R69, EG-R70).
import { COLORS } from '../config/schema';
import { parseIssueKey, type IssueRef } from '../keys/github-issue';
import { DEFAULT_KEY_PATTERN } from '../keys/jira-key';
import { evaluateTab, type ProjectCandidate } from '../lang/evaluate';
import { renderTemplate } from '../match/template';
import { normalizeUrl } from '../url/normalize';
import type { GroupTarget } from '../group/evaluate';
import type { Program, TabFacts } from '../lang/types';
import type { GroupColor, Snapshot, TabSnap } from '../types';
import type { Ref, WalkResult } from '../sources/hierarchy';
import { projectKeyFor, type KeyFor } from './roll-up';
import type { Project, ProjectAssignment, ProjectDef } from './types';

export { projectKeyFor, type KeyFor } from './roll-up';

/**
 * tabId → the project a tab joined by rules, the normalized URL it had then, and the assigning rule (key and index;
 * T15 persists it in RuntimeState.projectTabs, M3-R42/R66). Entries without the rule are from before it was stored.
 * `sig` is that rule's signature (ruleSig) when the tab joined: once the rule is gone or its signature differs, a
 * settings change has touched it, and only the tab's own candidate keeps it. Entries without it are from older builds.
 * `ownKey`: the tab's own key that rolled it up into the project (the assignment's ownKey, answered by Jira when it
 * rolled), so a later pass whose walk is pending or unknown keeps it by that key only (EG-R61).
 */
export type StickyMap = Map<number, { projectId: string; url: string; ruleKey?: string; index?: number; sig?: string; ownKey?: string }>;

export interface ResolveInput {
  snap: Snapshot;
  program: Program;
  facts: (tabId: number) => Partial<TabFacts>;
  projects: Project[];
  knownPrefixes: Set<string>;
  allowPrefixes: string[];
  now: number;
  sticky: StickyMap;
  /**
   * The tab ids manual entries hold, in `projects` and in the stored projects left out of it (tombstoned, archived): a
   * tab one of them holds is never rebound to another entry (M4-R58). Default: those of `projects`.
   */
  heldTabIds?: ReadonlySet<number>;
  /**
   * The ids of the archived projects (left out of `projects`). A sticky tab never leaves its project for one whose
   * candidate would resolve before this pass's creations, nor for a candidate ranked below it: the archived project
   * would only hold it out of any group (#238). One whose candidate would not resolve (create: false, prefix
   * unconfirmed) is passed over, even if another tab creates it later in the same pass. Default: none.
   */
  archived?: ReadonlySet<string>;
  /**
   * projectId → excluded URLs of the stored projects left out of `projects` (tombstoned, archived): a URL one of them
   * excludes never joins it, so a rule never revives a closed project the user took the tab out of. Default: none.
   */
  storedExcluded?: ReadonlyMap<string, readonly string[]>;
  /**
   * The ids of the stored projects with `noRollUp` (a restored merge), tombstoned and archived ones included (EG-R23):
   * their own key never rolls up, also once a rule revives them. Default: those of `projects`.
   */
  noRollUp?: ReadonlySet<string>;
  /**
   * Jira epic grouping, built by the engine: `walk` answers a candidate's root over one cache snapshot (pure; EG-R7:
   * it gets the candidate's tab), `hold` starts (or reads) the 3 s hold of a tab whose root is pending and is false
   * once it expired. Default: no roll-up.
   */
  rollUp?: {
    walk(ref: Ref, via: readonly string[] | undefined, tabId: number, stop?: (ref: Ref) => boolean): WalkResult;
    hold?(tabId: number): boolean;
    /** The connection's Jira host; undefined: none. A project with no `site` is on it (as fetchIssues reads it). */
    site?: string;
    /** Whether tab `tabId` is a Jira ticket tab for `key` on another host than `site` (EG-R7): it vouches for nothing. */
    offSite?(tabId: number, key: string): boolean;
  };
}
export interface ResolveResult {
  assignments: Map<number, ProjectAssignment>;
  /** Projects this pass created (not in `projects`). */
  created: Project[];
  /** projectId → summary from its creating tab: the rule's source `summary` field, else its `summary` extract. */
  summaries: Map<string, string>;
  /** The next sticky map: every rule assignment, keyed by tab. */
  sticky: StickyMap;
  /**
   * Manual entries whose own tab is gone and that took a tab in their project's group this pass (a browser restart):
   * the project, the entry's index in `manual` and its new tab id.
   */
  rebound: { projectId: string; index: number; tabId: number }[];
  /**
   * The keys pending walks still need (EG-R5: the own key or an ancestor), and the stale answers of root walks due a
   * refetch (R3-REPARENT): the engine queues their lookups.
   */
  rollUpPending: Set<string>;
  /** Tabs left unassigned this pass, waiting for their root where they are (`rollUp.hold`). */
  rollUpHeld: Set<number>;
}

/** A candidate as the passes see it: `key` is the one it joins (projectKeyFor), `own` its own key. */
type Cand = ProjectCandidate & { own: string; roll: KeyFor['state']; rootSummary?: string };

const projectId = (recipeId: string, key: string): string => `${recipeId}:${key}`;
/** A key's project prefix: everything before its last `-`, uppercased (`abc-def-12` → `ABC-DEF`). */
const prefixOf = (key: string): string => {
  const i = key.lastIndexOf('-');
  return (i < 0 ? key : key.slice(0, i)).toUpperCase();
};
const urlOf = (t: TabSnap): string => (t.pendingUrl ? t.pendingUrl : t.url);
/** A key the hierarchy lookups could ask Jira about (the default key pattern, as the engine's KEY_RE): it may vouch. */
const JIRA_KEY = new RegExp(`^${DEFAULT_KEY_PATTERN}$`);

/**
 * A compiled rule's signature: FNV-1a over its match, extract and actions as compiled (params substituted and
 * folded), so a setting that changes what the rule matches or extracts changes it, and one it does not use (a group
 * color, a title format) does not. Short, as it is stored with each sticky tab.
 */
function ruleSig(r: Program['rules'][number]): string {
  const j = JSON.stringify([r.rule.match, r.rule.extract, r.rule.actions]);
  let h = 0x811c9dc5;
  for (let i = 0; i < j.length; i++) { h ^= j.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return `${h.toString(16)}-${j.length}`;
}

export function resolveProjects(input: ResolveInput): ResolveResult {
  const { snap, program, now } = input;
  const norm = (url: string): string | undefined => normalizeUrl(url, program.dedupe)?.key;
  const recipeOf = new Map(program.rules.map((r) => [r.key, r.recipeId]));
  const byId = new Map(input.projects.map((p) => [p.id, p]));
  const created: Project[] = [];
  const assignments = new Map<number, ProjectAssignment>();
  const summaries = new Map<string, string>();
  const sticky: StickyMap = new Map();
  const confirmed = new Set([...input.allowPrefixes, ...input.knownPrefixes].map((p) => p.toUpperCase()));
  // The prefixes a `create: false` candidate is walked on (R13-UNCONFIRMED): the confirmed ones, those of the live
  // projects' keys that are Jira keys (the pattern the lookups ask; a Manual project's slug never is, EG-R69) on the
  // connection's site (EG-R70), and (added below) those of this pass's create candidates (ticket tabs) on it.
  const onSite = (p: Project | undefined): boolean => p !== undefined && (p.site === undefined || p.site === input.rollUp?.site);
  const vouched = new Set([...confirmed, ...input.projects.filter((p) => JIRA_KEY.test(p.key) && onSite(p)).map((p) => prefixOf(p.key))]);

  const normal = new Set(snap.windows.filter((w) => w.type === 'normal').map((w) => w.id));
  const tabs: { t: TabSnap; url: string }[] = [];
  for (const t of snap.tabs) {
    if (!normal.has(t.windowId) || t.pinned) continue;
    const url = norm(urlOf(t));
    if (url !== undefined) tabs.push({ t, url });
  }

  // Manual (#150, M4-R53): an entry holds its own tab while that tab is at the entry's URL. Otherwise it holds tabs at
  // its URL only inside the project's own titled group: the evidence Chrome keeps when it restores tabs under new ids
  // (a browser restart), and what Chrome's Duplicate or the user's drag into the group shows. A tab the user opened
  // elsewhere at that URL is left to its rules. An entry whose own tab is gone takes the first such tab as its own
  // (`rebound`), unless some entry already holds that tab by id: a tab id names at most one entry, because join and
  // removeTab act on every entry holding it (M4-R58). The first project listing a tab wins.
  const live = new Set(snap.tabs.map((t) => t.id));
  const defOf = new Map((program.projects ?? []).map((d) => [d.recipeId, d]));
  // The own-group test of each project with manual entries, built once per pass (its title is rendered once, not per tab).
  const ownGroupOf = new Map(input.projects.filter((p) => p.manual.length > 0).map((p) => [p, manualOwnGroup(defOf, p, input.projects)]));
  const entries = input.projects.flatMap((p) => p.manual.flatMap((m, index) => {
    const url = norm(m.url);
    return url === undefined ? [] : [{ p, index, tabId: m.tabId, url }];
  }));
  const groupTitle = new Map(snap.groups.map((g) => [g.id, g.title]));
  const inOwnGroup = (p: Project, t: TabSnap): boolean => ownGroupOf.get(p)!(groupTitle.get(t.groupId));
  const tabById = new Map(tabs.map((x) => [x.t.id, x]));
  const rebound: ResolveResult['rebound'] = [];
  const claim = (p: Project, t: TabSnap): void => { assignments.set(t.id, { projectId: p.id, key: p.key, via: 'manual', index: -1 }); };
  // Own tabs first; then each entry whose own tab is gone takes one tab in its group (so two entries at one URL take
  // two restored tabs); then every further copy in the group.
  for (const { p, tabId, url } of entries) {
    const own = tabId === undefined ? undefined : tabById.get(tabId);
    if (own && own.url === url && !assignments.has(own.t.id)) claim(p, own.t);
  }
  const held = input.heldTabIds ?? new Set(entries.flatMap(({ tabId }) => (tabId === undefined ? [] : [tabId])));
  for (const { p, index, tabId, url } of entries) {
    if (hasOwnTab(tabId, live)) continue;
    // A held tab (another entry's own tab, on another page for now) stays a member through the next loop.
    const next = tabs.find(({ t, url: u }) => u === url && !assignments.has(t.id) && !held.has(t.id) && inOwnGroup(p, t));
    if (!next) continue;
    claim(p, next.t);
    rebound.push({ projectId: p.id, index, tabId: next.t.id });
  }
  for (const { p, url } of entries) {
    for (const { t, url: u } of tabs) if (u === url && !assignments.has(t.id) && inOwnGroup(p, t)) claim(p, t);
  }

  /** Whether project `id` excludes `url`: by its own list, or by that of its stored record left out of `projects`. */
  const excluded = (id: string, url: string): boolean =>
    (byId.get(id)?.excluded.includes(url) ?? false) || (input.storedExcluded?.get(id)?.includes(url) ?? false);
  const ensure = (recipeId: string, key: string): Project => {
    const id = projectId(recipeId, key);
    let p = byId.get(id);
    if (!p) {
      p = { id, recipeId, key, createdAt: now, updatedAt: now, manual: [], excluded: [], linked: [] };
      byId.set(id, p);
      created.push(p);
    }
    return p;
  };
  const sigs = new Map(program.rules.map((r) => [r.key, ruleSig(r)]));
  const join = (tabId: number, url: string, p: Project, c: Pick<Cand, 'ruleKey' | 'index'> & { own?: string }): void => {
    const ownKey = c.own !== undefined && c.own !== p.key ? c.own : undefined;
    assignments.set(tabId, { projectId: p.id, key: p.key, via: 'rule', ruleKey: c.ruleKey, index: c.index, ...(ownKey !== undefined && { ownKey }) });
    const sig = sigs.get(c.ruleKey);
    sticky.set(tabId, { projectId: p.id, url, ruleKey: c.ruleKey, index: c.index, ...(sig !== undefined && { sig }), ...(ownKey !== undefined && { ownKey }) });
  };

  /**
   * Whether a candidate can resolve now: its project exists, it creates, or its own key's prefix is confirmed (before
   * the roll-up). One whose project excludes this tab's URL never applies to it.
   */
  const resolvable = (c: Cand, url: string): boolean => {
    const id = projectId(recipeOf.get(c.ruleKey)!, c.key);
    return !excluded(id, url) && (c.create || byId.has(id) || confirmed.has(prefixOf(c.own)));
  };

  // Roll-up: each candidate's key through projectKeyFor; the keys pending walks need, and the tabs held for them.
  const rollUpPending = new Set<string>();
  const rollUpHeld = new Set<number>();
  const noRollUp = input.noRollUp ?? new Set(input.projects.filter((p) => p.noRollUp).map((p) => p.id));
  const roll = (t: TabSnap, c: ProjectCandidate, recipeId: string): Cand => {
    const w = input.rollUp?.walk;
    const k = projectKeyFor(c, recipeId, { ...(w && { walk: (ref, via, stop) => w(ref, via, t.id, stop) }), ...(input.archived && { archived: input.archived }), noRollUp });
    for (const n of k.need ?? []) rollUpPending.add(n);
    return { ...c, key: k.key, own: c.key, roll: k.state, ...(k.summary !== undefined && { rootSummary: k.summary }) };
  };

  // Rule candidates, and sticky membership for tabs whose URL is unchanged. A sticky tab's candidates are those ranked
  // before its sticky one, and `keep` is the project and candidate that keep it when none of them resolves.
  type Keep = { p: Project; c: Pick<Cand, 'ruleKey' | 'index'> & { own?: string } };
  type Pending = { t: TabSnap; url: string; cands: Cand[]; keep?: Keep };
  const pending: Pending[] = [];
  // Every tab's candidates first, so the prefixes of all create candidates are vouched for before any walk.
  const evaluated = tabs.flatMap(({ t, url }) => {
    if (assignments.has(t.id)) return [];
    const f = input.facts(t.id);
    const cs = (evaluateTab(program, { ...f, tab: t }, now).project ?? []).flatMap((c) => {
      const recipeId = recipeOf.get(c.ruleKey);
      return recipeId === undefined ? [] : [{ c, recipeId }];
    });
    for (const { c } of cs) if (c.create && JIRA_KEY.test(c.key) && !input.rollUp?.offSite?.(t.id, c.key)) vouched.add(prefixOf(c.key));
    return [{ t, url, cs }];
  });
  // A candidate that creates, whose own project exists on the connection's site (EG-R70), or whose own prefix is
  // vouched for is walked; any other stays on its own key, never pending, so never looked up or held (R13-UNCONFIRMED).
  const walked = (c: ProjectCandidate, recipeId: string): boolean => c.create || onSite(byId.get(projectId(recipeId, c.key))) || vouched.has(prefixOf(c.key));
  for (const { t, url, cs } of evaluated) {
    const cands = cs.map(({ c, recipeId }): Cand => (walked(c, recipeId) ? roll(t, c, recipeId) : { ...c, own: c.key, roll: 'own' }));
    const s = input.sticky.get(t.id);
    const sp = s && s.url === url ? byId.get(s.projectId) : undefined;
    if (sp && !excluded(sp.id, url)) {
      // The tab's own candidate for that key, else the rule that assigned it (at its current index), else the
      // lowest-priority assignProject rule of the recipe (a sticky tab never outranks a group rule it might not have
      // outranked). When a settings change turned the assigning rule off or changed it (its signature differs), only
      // the tab's own candidate keeps it: the rule may no longer match (#196). A candidate of the assigning rule whose
      // root is pending or unknown (a failed lookup, EG-R36) is its own too when its key is the one that rolled the tab
      // in (the sticky ownKey, EG-R61): it stays where it is until the root is known (no bouncing). Another key of that
      // rule never is (an unanswered title key would be credited to the project). So is one rolled up from the
      // project's key to an archived root: the tab stays in its own key's project until the root is unarchived (EG-R22).
      // A tab kept by the fallback keeps the sticky key that rolled it in (EG-R61), so it never counts as the project's
      // own ticket (EG-R32).
      const rolledToArchived = (c: Cand): boolean => c.roll === 'rolled' && (input.archived?.has(projectId(recipeOf.get(c.ruleKey)!, c.key)) ?? false);
      const own = cands.find((c) => recipeOf.get(c.ruleKey) === sp.recipeId
        && (c.key === sp.key || (c.own === sp.key && rolledToArchived(c))
          || ((c.roll === 'pending' || c.roll === 'unknown') && c.ruleKey === s?.ruleKey && s.ownKey !== undefined && c.own === s.ownKey)));
      const assigned = s?.ruleKey !== undefined ? program.rules.find((r) => r.key === s.ruleKey && r.recipeId === sp.recipeId) : undefined;
      const changed = s?.sig !== undefined && (!assigned || s.sig !== sigs.get(assigned.key));
      const fallback = assigned ?? program.rules.filter((r) => r.recipeId === sp.recipeId && r.rule.actions.some((a) => 'assignProject' in a)).at(-1);
      const c = own ?? (!changed && fallback ? { ruleKey: fallback.key, index: fallback.index, ...(s?.ownKey !== undefined && { own: s.ownKey }) } : undefined);
      if (c) {
        // Ranked before it: the candidates listed before its own, else those of its rule (other keys) and earlier
        // ones (the two agree because candidates come in rule-priority order and `index` is that priority). Cut at
        // the first one naming an archived project that would resolve (`archived`); pass over the others.
        const ranked = (own ? cands.slice(0, cands.indexOf(own)) : cands.filter((x) => x.index <= c.index))
          .filter((x) => recipeOf.get(x.ruleKey) !== undefined);
        const isArchived = (x: Cand): boolean => input.archived?.has(projectId(recipeOf.get(x.ruleKey)!, x.key)) ?? false;
        const cut = ranked.findIndex((x) => isArchived(x) && resolvable(x, url));
        pending.push({ t, url, cands: (cut < 0 ? ranked : ranked.slice(0, cut)).filter((x) => !isArchived(x)), keep: { p: sp, c } });
        continue;
      }
    }
    if (cands.length) pending.push({ t, url, cands: cands.filter((c) => recipeOf.get(c.ruleKey) !== undefined) });
  }

  /**
   * The first summary a project's creating tab reports: its rule's source `summary` field, else its extract. A rolled-up
   * candidate reports its root's summary from the walk only, never its own ticket's.
   */
  const noteSummary = (p: Project, t: TabSnap, c: Cand): void => {
    const v = c.roll === 'rolled' ? undefined : input.facts(t.id).source?.[c.ruleKey]?.data?.summary;
    const s = c.roll === 'rolled' ? c.rootSummary : typeof v === 'string' && v !== '' ? v : c.summary;
    if (s !== undefined && !summaries.has(p.id)) summaries.set(p.id, s);
  };
  const create = (t: TabSnap, url: string, c: Cand): boolean => {
    const recipeId = recipeOf.get(c.ruleKey)!;
    if (excluded(projectId(recipeId, c.key), url)) return false;
    const p = ensure(recipeId, c.key);
    join(t.id, url, p, c);
    noteSummary(p, t, c);
    return true;
  };

  /**
   * Whether tab `x`, about to join by `c`, waits for `c`'s pending root instead (added to rollUpHeld): only a tab with
   * no sticky membership, grouped or not (one Chrome opened in its opener's group waits there), while `rollUp.hold`
   * says so.
   */
  const holds = (x: Pending, c: Cand): boolean => {
    if (c.roll !== 'pending' || x.keep || !input.rollUp?.hold?.(x.t.id)) return false;
    rollUpHeld.add(x.t.id);
    return true;
  };

  // Pass 1: tabs whose first candidate creates (ticket tabs).
  const rest: typeof pending = [];
  for (const x of pending) {
    const first = x.cands[0];
    if (first?.create && resolvable(first, x.url) && holds(x, first)) continue;
    if (!(first?.create && create(x.t, x.url, first))) rest.push(x);
  }
  // Pass 2a: tabs whose first candidate that can resolve now creates, so a PR listed before such a tab still finds
  // the project in 2b (M3-R56).
  const later: typeof rest = [];
  for (const x of rest) {
    const c = x.cands.find((y) => resolvable(y, x.url));
    if (c?.create && holds(x, c)) continue;
    if (!(c?.create && create(x.t, x.url, c))) later.push(x);
  }
  /**
   * Joins the first of `x.cands` that resolves (creates, exists, or has a confirmed prefix), or holds the tab for it;
   * when none resolves, holds the tab for the first pending one that cannot resolve yet; false otherwise.
   */
  const settle = (x: Pending): boolean => {
    const { t, url } = x;
    let wait: Cand | undefined;
    for (const c of x.cands) {
      if (!resolvable(c, url)) {
        if (!wait && c.roll === 'pending') wait = c;
        continue;
      }
      if (holds(x, c)) return true;
      if (c.create) return create(t, url, c);
      const recipeId = recipeOf.get(c.ruleKey)!;
      const p = byId.get(projectId(recipeId, c.key));
      if (p) {
        join(t.id, url, p, c);
        return true;
      }
      const np = ensure(recipeId, c.key);
      join(t.id, url, np, c);
      noteSummary(np, t, c);
      return true;
    }
    // None resolves now, but a pending one may once its root is known (the root's project, or one a held tab creates):
    // the tab waits for it rather than go to another group rule and move later (T9-I1b). Only a vouched prefix's
    // candidate is ever pending (R13-UNCONFIRMED): a key nothing vouches for never holds the tab.
    return wait !== undefined && holds(x, wait);
  };
  // Pass 2b: the first candidate that resolves; a sticky tab none of whose candidates resolves stays.
  for (const x of later) if (!settle(x) && x.keep) join(x.t.id, x.url, x.keep.p, x.keep.c);
  return { assignments, created, summaries, sticky, rebound, rollUpPending, rollUpHeld };
}

/** An issue's title forms, least to most specific: `#N`, `repo#N`, `owner/repo#N`. */
const issueForms = (r: IssueRef): string[] => [`#${r.number}`, `${r.repo}#${r.number}`, `${r.owner}/${r.repo}#${r.number}`];

/**
 * The base form of an issue title template (an index into issueForms): `owner/repo#N` (the key, so never escalated)
 * when it starts with `{owner}/{repo}#{num}`, `repo#N` when it starts with `{repo}#{num}`, else `#N`.
 */
const baseForm = (template: string): number => (template.startsWith('{owner}/{repo}#{num}') ? 2 : template.startsWith('{repo}#{num}') ? 1 : 0);

/**
 * An issue project's title prefix: the base form of `def.title`, or the more specific `prefix` (issueTitlePrefixes)
 * when two open projects would otherwise share it.
 */
function issueHead(def: ProjectDef, r: IssueRef, prefix: string | undefined): string {
  const forms = issueForms(r);
  return forms[Math.max(baseForm(def.title), prefix === undefined ? 0 : forms.indexOf(prefix))]!;
}

/**
 * The project's group title: `def.title` rendered with `{key, summary, name}` (and an issue key's `{owner, repo, num}`);
 * with no summary or name, just the key, or for a GitHub issue key the template's base form (`#N`, `repo#N` for a
 * `{repo}#{num}` template, `owner/repo#N` for an `{owner}/{repo}#{num}` one). `prefixes` (issueTitlePrefixes of the
 * open projects) replaces an issue title's leading base form with a more specific one (`repo#N`, `owner/repo#N`) when
 * two open projects would collide.
 */
export function projectGroupTitle(def: ProjectDef, p: Project, prefixes?: ReadonlyMap<string, string>): string {
  const r = parseIssueKey(p.key);
  if (!r) return p.summary || p.name ? renderTemplate(def.title, templateVars(p)) : p.key;
  const base = issueForms(r)[baseForm(def.title)]!;
  const head = issueHead(def, r, prefixes?.get(p.id));
  if (!(p.summary || p.name)) return head;
  const t = renderTemplate(def.title, templateVars(p));
  return t.startsWith(base) && !/\d/.test(t.charAt(base.length)) ? head + t.slice(base.length) : t;
}

/**
 * The least specific group title prefix each GitHub issue project in `projects` (the open ones, those with tabs) can
 * use: `#N`, or, when two of them have the same number, `repo#N`, or `owner/repo#N` when their repo names are the same
 * too. A `{repo}#{num}` template never goes below `repo#N`, an `{owner}/{repo}#{num}` one never below `owner/repo#N`
 * (projectGroupTitle). The check spans every open project, whatever its window: the planner matches groups by title,
 * so two projects must never share one (Review Focus 2).
 */
export function issueTitlePrefixes(projects: Iterable<Project>): Map<string, string> {
  const byNumber = new Map<number, { id: string; owner: string; repo: string }[]>();
  const seen = new Set<string>();
  for (const p of projects) {
    const r = parseIssueKey(p.key);
    if (!r || seen.has(p.id)) continue;
    seen.add(p.id);
    byNumber.set(r.number, [...(byNumber.get(r.number) ?? []), { id: p.id, owner: r.owner, repo: r.repo }]);
  }
  const out = new Map<string, string>();
  for (const [n, list] of byNumber) {
    for (const x of list) {
      const sameRepo = list.filter((y) => y.repo === x.repo).length;
      out.set(x.id, list.length === 1 ? `#${n}` : sameRepo === 1 ? `${x.repo}#${n}` : `${x.owner}/${x.repo}#${n}`);
    }
  }
  return out;
}

/** A project's values for its recipe's title and color templates: `{key}`, `{summary}`, (M4 T6) `{name}`, and an issue key's `{owner}`, `{repo}`, `{num}`. */
function templateVars(p: Project): Record<string, string> {
  const r = parseIssueKey(p.key);
  return { key: p.key, summary: p.summary ?? '', name: p.name ?? '', ...(r && { owner: r.owner, repo: r.repo, num: String(r.number) }) };
}

/**
 * True when a group titled `title` is the project `key`'s: exactly the key, or `<key> · …`. For a GitHub issue key, the
 * project's title `prefix` (its group title's head; default `#N`) or a more specific one of its own (`repo#N`,
 * `owner/repo#N`): a project titled `web#12` never takes a bare `#12` group, which may be another repo's.
 */
export function titleBelongsToProject(title: string, key: string, prefix?: string): boolean {
  const r = parseIssueKey(key);
  const forms = r ? issueForms(r) : [key];
  const from = r && prefix !== undefined ? Math.max(0, forms.indexOf(prefix)) : 0;
  return forms.slice(from).some((h) => title === h || title.startsWith(`${h} · `));
}

/**
 * Whether a group titled `title` (undefined: ungrouped) is the project's own group: its rendered title (`def`'s, when
 * its recipe is known), or one titleBelongsToProject accepts. `prefixes` (issueTitlePrefixes of the open projects)
 * picks a GitHub issue project's title head, so it never takes a less specific `#N` group that may be another repo's.
 * Build it once per project and pass: the title is rendered here, not per call.
 */
export function isOwnGroup(def: ProjectDef | undefined, p: Project, prefixes?: ReadonlyMap<string, string>): (title: string | undefined) => boolean {
  const own = def && projectGroupTitle(def, p, prefixes);
  const issue = parseIssueKey(p.key);
  const prefix = def && issue && prefixes ? issueHead(def, issue, prefixes.get(p.id)) : undefined;
  return (title) => title !== undefined && (title === own || titleBelongsToProject(title, p.key, prefix));
}

/**
 * resolveProjects' own-group test for a project's manual entries: lenient (isOwnGroup with no prefixes: any title head
 * of its own, as its group may have been named while it was the only open project of its number), except that a GitHub
 * issue project whose number another project in `projects` shares never takes the bare `#N` forms, which may be that
 * project's group. It then takes its own title rendered with its summary or name (`#12 · A`: its group while it was the
 * only #12 open, unless another of them renders the same) or its `repo#N` / `owner/repo#N` forms.
 */
function manualOwnGroup(defOf: ReadonlyMap<string, ProjectDef>, p: Project, projects: readonly Project[]): (title: string | undefined) => boolean {
  const def = defOf.get(p.recipeId);
  const r = parseIssueKey(p.key);
  const twins = r ? projects.filter((q) => q.id !== p.id && parseIssueKey(q.key)?.number === r.number) : [];
  if (twins.length === 0) return isOwnGroup(def, p);
  const strict = isOwnGroup(def, p, issueTitlePrefixes([p, ...twins]));
  const own = def && (p.summary || p.name) ? projectGroupTitle(def, p) : undefined;
  const shared = twins.some((q) => { const d = defOf.get(q.recipeId); return d !== undefined && projectGroupTitle(d, q) === own; });
  return (title) => strict(title) || (own !== undefined && !shared && title === own);
}

/**
 * Whether a manual entry still has its own tab: a tab with its id is open (#150, M4-R53), whatever page it shows. While
 * it has, the entry takes no other tab: not one in its group (resolveProjects), not the tab an undo reopened
 * (ProjectService.bindUndone). Ids from an earlier browser session, which Chrome reuses for other tabs, are dropped
 * after the browser starts (runtime.onStartup, dropStaleIds in engine/projects/repair.ts), so an open id is the entry's own tab.
 */
export function hasOwnTab(tabId: number | undefined, live: ReadonlySet<number>): boolean {
  return tabId !== undefined && live.has(tabId);
}

/**
 * The planner override (PlanContext.overrides, M3-R39) for each assigned tab: its project's group. A project with no
 * def (its recipe is gone) or an assignment to an unknown project gets no target.
 */
export function projectTargets(assignments: Map<number, ProjectAssignment>, projects: Project[], defs: ProjectDef[]): Map<number, GroupTarget> {
  const byId = new Map(projects.map((p) => [p.id, p]));
  const defOf = new Map(defs.map((d) => [d.recipeId, d]));
  const out = new Map<number, GroupTarget>();
  const assigned = new Set([...assignments.values()].map((a) => a.projectId));
  const prefixes = issueTitlePrefixes(projects.filter((p) => assigned.has(p.id)));
  // Each project's group title and own-group test, rendered once per call, not per tab.
  const titles = new Map<Project, { title: string; titleMatches: (title: string | undefined) => boolean }>();
  for (const [tabId, a] of assignments) {
    const p = byId.get(a.projectId);
    const def = p && defOf.get(p.recipeId);
    if (!p || !def) continue;
    let named = titles.get(p);
    if (!named) titles.set(p, (named = { title: projectGroupTitle(def, p, prefixes), titleMatches: isOwnGroup(def, p, prefixes) }));
    const rendered = p.color ?? renderTemplate(def.color, templateVars(p));
    const valid = COLORS.has(rendered);
    const ruleId = a.ruleKey ?? `${p.recipeId}/project`;
    // Manual-only (a saved group): its group is the user's, so it is not strict (a tab Chrome or the user puts into it
    // stays) and has no place in the order pass (M4-R16).
    const manualOnly = def.join.length === 1 && def.join[0] === 'manual';
    out.set(tabId, {
      key: ruleId, ruleId, index: a.index, ruleIndex: a.index, title: named.title,
      color: (valid ? rendered : 'grey') as GroupColor, collapsed: false, sortGroups: 'creation', strict: !manualOnly, merge: false,
      dryRun: false, anchors: [], titleMatches: named.titleMatches,
      ...(manualOnly ? { unordered: true as const } : {}),
      ...(valid ? {} : { invalidColor: true as const }),
    });
  }
  return out;
}
