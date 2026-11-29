// Projects: the constants and free helpers the ProjectService modules share (engine/projects.ts).
import { issueTitlePrefixes } from '../../core/projects/resolve';
import type { Program } from '../../core/lang/types';
import type { Project, ProjectAssignment, ProjectCardData } from '../../core/projects/types';
import type { Snapshot, TabSnap } from '../../core/types';
import { normalizeUrl } from '../../core/url/normalize';

export const MANUAL_RECIPE = 'manual-project';
/** Linked-PR searches per project at most this often (spec: 15 min). */
export const LINKED_REFRESH_MS = 15 * 60_000;
/** storage.session: ProjectContext.lastMembers (M4-R21), so the first pass of a new worker compares with the last one. */
export const LAST_MEMBERS_KEY = 'projects.lastMembers';
/**
 * storage.session flag, set by runtime.onStartup (ProjectService.browserStarted) and cleared once dropStaleIds (repair.ts)
 * has checked the stored manual tab ids: true => those ids are from the previous browser session. An extension update or
 * reload, a worker restart, or turning global dry run or a recipe on or off never sets it: tab ids are still valid then.
 */
export const IDS_STALE_KEY = 'projects.idsStale';

export const urlOf = (t: TabSnap): string => (t.pendingUrl ? t.pendingUrl : t.url);
export const hostOf = (url: string): string | undefined => { try { return new URL(url).host; } catch { return undefined; } };
/** Whether `url` is the ticket page of `key` (path `/browse/<key>`): a ticket tab, unlike any other page of its site. */
export function isTicketOf(url: string, key: string): boolean {
  try {
    return decodeURIComponent(new URL(url).pathname).replace(/\/$/, '') === `/browse/${key}`;
  } catch {
    return false;
  }
}
/**
 * projectId → the host of its ticket tab (M3-R110): a tab joined by a `jira.issue` rule at `/browse/<key>`, the lowest
 * tab id first, so the site never depends on the order of the assignments.
 */
export function ticketSites(program: Program, snap: Snapshot, assignments: Map<number, ProjectAssignment>): Map<string, string> {
  const jira = new Set(program.rules.filter((r) => r.rule.source?.query === 'jira.issue').map((r) => r.key));
  const tabs = new Map(snap.tabs.map((t) => [t.id, t]));
  const out = new Map<string, string>();
  for (const [id, a] of [...assignments].sort(([x], [y]) => x - y)) {
    const t = tabs.get(id);
    const host = t && a.ruleKey !== undefined && jira.has(a.ruleKey) && isTicketOf(urlOf(t), a.key) ? hostOf(urlOf(t)) : undefined;
    if (host !== undefined && !out.has(a.projectId)) out.set(a.projectId, host);
  }
  return out;
}
export const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null;
/** `tabs` in tab-bar order: windows in snapshot order, then the lowest tab index; tabs in index order. */
export function tabBarOrder(snap: Snapshot, tabs: TabSnap[]): TabSnap[] {
  const winOrder = new Map(snap.windows.map((w, i) => [w.id, i]));
  const rank = (w: number): number => winOrder.get(w) ?? snap.windows.length;
  return [...tabs].sort((a, b) => rank(a.windowId) - rank(b.windowId) || a.windowId - b.windowId || a.index - b.index);
}
/** Closed by Close group (M3-R84): kept for undo, out of membership and the UI. */
export const isTomb = (p: Project): boolean => p.closedAt !== undefined;
export const revive = (p: Project): void => { delete p.closedAt; delete p.closedIds; };
/** Archived by the user (M4 T9): takes no tab, and a rule assigning its key does not bring it back. */
export const isArchived = (p: Project): boolean => p.archivedAt !== undefined;
/**
 * Gives manual entries (`p.manual[index]`, `p` one of `all`) a new tab id, in place: the rebound write-back, bindUndone and
 * onReplaced (#150). A tab id names at most one manual entry across all stored projects, tombstoned and archived ones
 * included (M4-R58), because join and removeTab drop every entry holding it: an id some entry already holds is not
 * given. Returns the projects it changed.
 */
export function setTabIds(all: Project[], moves: { p: Project; index: number; tabId: number }[]): Set<Project> {
  const changed = new Set<Project>();
  for (const { p, index, tabId } of moves) {
    if (!p.manual[index] || all.some((x) => x.manual.some((m) => m.tabId === tabId))) continue;
    p.manual = p.manual.map((m, i) => (i === index ? { ...m, tabId } : m));
    changed.add(p);
  }
  return changed;
}
/** Every manual entry of `ps` that `match` accepts, as setTabIds moves to `tabId`. */
export const movesOf = (ps: Project[], match: (m: Project['manual'][number]) => boolean, tabId: number) =>
  ps.flatMap((p) => p.manual.flatMap((m, index) => (match(m) ? [{ p, index, tabId }] : [])));
/**
 * Where the Projects page lists a stored project (M4 T9), `open` being the projects with a tab this pass: an open card,
 * Saved (kept, nothing open) or Archived. Undefined: listed nowhere (not kept, nothing open), so it waits only to be
 * pruned (project-clock.ts) or revived by an undo.
 */
export function listedAs(p: Project, open: Set<string>): 'Open' | 'Saved' | 'Archived' | undefined {
  if (isArchived(p)) return 'Archived';
  if (open.has(p.id)) return 'Open';
  return p.keep ? 'Saved' : undefined;
}
export const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

export function norm(program: Program, url: string): string {
  return normalizeUrl(url, program.dedupe)?.key ?? url;
}

/** issueTitlePrefixes of the projects in `open` (those with tabs): their group titles as projectTargets renders them. */
export function openPrefixes(projects: Project[], open: ReadonlySet<string>): Map<string, string> {
  return issueTitlePrefixes(projects.filter((p) => open.has(p.id)));
}

/** ProjectCardData.prTitle: the first linked PR's own title, for a project with no ticket summary and no name. */
export function prTitleOf(p: Project): Pick<ProjectCardData, 'prTitle'> {
  if (p.summary !== undefined || p.name !== undefined) return {};
  const t = p.linked.find((l) => l.title.trim() !== '' && l.title !== l.url)?.title;
  return t === undefined ? {} : { prTitle: t };
}
