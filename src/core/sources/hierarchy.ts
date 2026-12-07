// Hierarchy sources and the roll-up walk (Jira epic grouping). Pure: reads cached source data through HierarchyData.
import type { ConnectionKind } from '../connections/types';
import type { TabSnap } from '../types';
import { isJiraTicketTab } from '../url/jira-ticket';
import type { JiraIssue } from './types';

export type RefKind = 'jira-key'; // later: 'github-pr', 'github-run', 'github-issue'
export interface Ref {
  kind: RefKind;
  id: string;
}
/**
 * One answer a source needs: the cached issue (only entries with hierarchyKnown), `pending` (no answer yet, however
 * long it takes: Revision 4) or `failed` (it can never be answered). `refresh` (R3-REPARENT): a stale answer, due a
 * refetch and askable now: it still answers, and the walk names its key.
 */
export type Lookup<T> = { state: 'answered'; data: T; refresh?: true } | { state: 'pending' } | { state: 'failed' };
/**
 * `answeredPrefixes`: the project prefixes of the keys an issue lookup answered (EG-R93: a confirmed prefix, Revision 5,
 * when only an epic's project is stored). Default: none.
 */
export interface HierarchyData {
  jiraIssue(key: string): Lookup<JiraIssue>;
  answeredPrefixes?(): Iterable<string>;
}
/** `refresh`: the step's answer is stale and due a refetch (Lookup `refresh`). */
export type StepResult =
  | { next: Ref; summary?: string; nextIsRoot?: true; refresh?: true } // nextIsRoot: the child's answer already says next is at the top
  | { root: true; refresh?: true }
  | { pending: true }
  | { unknown: true };
interface SourceBase {
  name: string;
  from: RefKind;
  to: RefKind;
  connectionKind: ConnectionKind;
}
/** A `parent` source steps a ref towards its root; a `children` source (follow-up) lists a root's members, never walked (EG-R8). */
export type HierarchySource =
  | (SourceBase & { provides: 'parent'; step(ref: Ref, data: HierarchyData): StepResult })
  | (SourceBase & { provides: 'children'; step?: undefined });

/** Jira's parent field: walk below epic level (1); an issue at level >= 1 or without a parent is the root. */
const jiraParent: HierarchySource = {
  name: 'jira.parent',
  from: 'jira-key',
  to: 'jira-key',
  connectionKind: 'jira',
  provides: 'parent',
  step(ref, data) {
    const l = data.jiraIssue(ref.id);
    if (l.state === 'failed') return { unknown: true };
    // An entry without hierarchyKnown (older build, page reading) is no answer, never "no parent".
    if (l.state === 'pending' || !l.data.hierarchyKnown) return { pending: true };
    const { level, parent } = l.data;
    if ((level !== undefined && level >= 1) || !parent)
      return l.refresh ? { root: true, refresh: true } : { root: true };
    const next: StepResult = {
      next: { kind: 'jira-key', id: parent.key },
      ...(l.refresh && { refresh: true as const }),
    };
    if (parent.summary !== undefined) next.summary = parent.summary;
    if (parent.level !== undefined && parent.level >= 1) next.nextIsRoot = true;
    return next;
  },
};

/** Jira's children of a parent (`parent = A`, jira.children query): lists an epic's tree top-down; never walked (EG-R8). */
const jiraChildren: HierarchySource = {
  name: 'jira.children',
  from: 'jira-key',
  to: 'jira-key',
  connectionKind: 'jira',
  provides: 'children',
};

export const HIERARCHY_SOURCES: readonly HierarchySource[] = [jiraParent, jiraChildren];
export const MAX_WALK_STEPS = 8;

/**
 * EG-R5: `need` names the refs whose step had no answer yet (the own key or an ancestor), so the caller can fetch them;
 * on `unknown`, a cycle's (R12-CYCLE) stale answers due a refetch (no `need`: nothing to ask). On a root
 * (R3-REPARENT), the refs whose stale answers are due a refetch: the root stands meanwhile (no hold), and a ticket
 * moved to another epic in Jira moves at the next refresh.
 */
export type WalkResult =
  | { root: Ref; path: Ref[]; summary?: string; via: string[]; need?: string[] } // path: own ref … root; via: source names used
  | { pending: true; need: string[] }
  | { unknown: true; need?: string[] };

const sameRef = (a: Ref, b: Ref) => a.kind === b.kind && a.id === b.id;

/** The walk so far: the refs from the own one to `cur`, the sources used, the stale answers due a refetch. */
interface WalkState {
  cur: Ref;
  path: Ref[];
  via: string[];
  refresh: string[];
  summary?: string;
}

/**
 * One step up from `s.cur` through the first of `order` whose `from` is its kind: `'next'` moved `s.cur` up, `'stop'`
 * stops at it (no such source, a root, or a next ref known to be the root), else the walk's result.
 */
function advance(s: WalkState, order: readonly HierarchySource[], data: HierarchyData): WalkResult | 'next' | 'stop' {
  const src = order.find((x) => x.from === s.cur.kind);
  if (!src?.step) return 'stop';
  if (!s.via.includes(src.name)) s.via.push(src.name);
  const r = src.step(s.cur, data);
  if ('pending' in r) return { pending: true, need: [s.cur.id] };
  if ('unknown' in r) return { unknown: true };
  if (r.refresh) s.refresh.push(s.cur.id);
  if ('root' in r) return 'stop';
  // A repeated ref: a cycle, which only stale cached answers make (Jira's levels allow none). Each end would see the
  // other as its root, and its tabs would move back and forth (R12-CYCLE): unknown, naming the stale answers due a
  // refetch (only those: a need nobody fetches would re-plan in a loop).
  if (s.path.some((p) => sameRef(p, r.next)))
    return s.refresh.length > 0 ? { unknown: true, need: s.refresh } : { unknown: true };
  s.path.push(r.next);
  s.cur = r.next;
  s.summary = r.summary;
  return r.nextIsRoot ? 'stop' : 'next';
}

/**
 * Walk `ref` up to its root: at each ref, the first `parent` source (in `via` order when given, which also limits
 * the sources to those named; else registry order) whose `from` is the ref's kind. No such source: the ref is the
 * root. A repeated ref or MAX_WALK_STEPS steps stop at the last good ref. A root of a kind other than `rootKind`,
 * or any unknown step, is unknown; any pending step is pending.
 */
export function walk(
  ref: Ref,
  o: { rootKind: RefKind; data: HierarchyData; via?: readonly string[]; sources?: readonly HierarchySource[] },
): WalkResult {
  const all = (o.sources ?? HIERARCHY_SOURCES).filter((s) => s.provides === 'parent');
  const order = o.via ? o.via.flatMap((n) => all.filter((s) => s.name === n)) : all;
  const s: WalkState = { cur: ref, path: [ref], via: [], refresh: [] };
  for (let steps = 0; steps < MAX_WALK_STEPS; steps++) {
    const r = advance(s, order, o.data);
    if (r === 'stop') break;
    if (r !== 'next') return r;
  }
  const { cur, path, summary, via, refresh } = s;
  if (cur.kind !== o.rootKind) return { unknown: true };
  return {
    root: cur,
    path,
    ...(summary !== undefined && { summary }),
    via,
    ...(refresh.length > 0 && { need: refresh }),
  };
}

/**
 * What the engine reads: the walk the resolver asks per candidate tab (ResolveInput.rollUp), over `data`; `hasTree`:
 * whether `key` is a root whose tree (a `children` source) a card lists: a Jira epic, level 1 or above (EG-R12).
 */
export interface Hierarchy extends HierarchyData {
  walk(ref: Ref, via: readonly string[] | undefined, tab: TabSnap): WalkResult;
  hasTree(key: string): boolean;
  answeredPrefixes(): Iterable<string>;
}
const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return undefined;
  }
};

/**
 * The roll-up over `data` (one cache snapshot) through `sources` (default: the registry), rooted at `jira-key`. A Jira
 * ticket tab or board of the ref's key on a host other than `site` (the connection's) is unknown (R7/R60).
 */
export function hierarchyView(data: HierarchyData, site?: string, sources?: readonly HierarchySource[]): Hierarchy {
  return {
    jiraIssue: (key) => data.jiraIssue(key),
    answeredPrefixes: () => data.answeredPrefixes?.() ?? [],
    walk(ref, via, tab) {
      const url = tab.pendingUrl || tab.url;
      if (isJiraTicketTab(url, ref.id) && hostOf(url) !== site) return { unknown: true };
      return walk(ref, { rootKind: 'jira-key', data, ...(via && { via }), ...(sources && { sources }) });
    },
    hasTree(key) {
      const l = data.jiraIssue(key);
      return l.state === 'answered' && (l.data.level ?? -1) >= 1;
    },
  };
}
