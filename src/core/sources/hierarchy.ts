// Hierarchy sources and the roll-up walk (Jira epic grouping). Pure: reads cached source data through HierarchyData.
import type { ConnectionKind } from '../connections/types';
import type { JiraIssue } from './types';

export type RefKind = 'jira-key'; // later: 'github-pr', 'github-run', 'github-issue'
export interface Ref { kind: RefKind; id: string }
/**
 * One answer a source needs: the cached issue (only entries with hierarchyKnown), or why there is none. `retry`
 * (EG-R24): the failed lookup may be asked again now (its back-off is over), so the walk names its key. `refresh`
 * (R3-REPARENT): a stale answer, due a refetch and askable now: it still answers, and the walk names its key.
 */
export type Lookup<T> = { state: 'answered'; data: T; refresh?: true } | { state: 'pending' } | { state: 'failed'; retry?: true };
export interface HierarchyData { jiraIssue(key: string): Lookup<JiraIssue> }
/** `refresh`: the step's answer is stale and due a refetch (Lookup `refresh`). */
export type StepResult =
  | { next: Ref; summary?: string; nextIsRoot?: true; refresh?: true } // nextIsRoot: the child's answer already says next is at the top
  | { root: true; refresh?: true } | { pending: true } | { unknown: true; retry?: true };
interface SourceBase { name: string; from: RefKind; to: RefKind; connectionKind: ConnectionKind }
/** A `parent` source steps a ref towards its root; a `children` source (follow-up) lists a root's members, never walked (EG-R8). */
export type HierarchySource =
  | (SourceBase & { provides: 'parent'; step(ref: Ref, data: HierarchyData): StepResult })
  | (SourceBase & { provides: 'children'; step?: undefined });

/** Jira's parent field: walk below epic level (1); an issue at level >= 1 or without a parent is the root. */
const jiraParent: HierarchySource = {
  name: 'jira.parent', from: 'jira-key', to: 'jira-key', connectionKind: 'jira', provides: 'parent',
  step(ref, data) {
    const l = data.jiraIssue(ref.id);
    if (l.state === 'failed') return l.retry ? { unknown: true, retry: true } : { unknown: true };
    // An entry without hierarchyKnown (older build, page reading) is no answer, never "no parent".
    if (l.state === 'pending' || !l.data.hierarchyKnown) return { pending: true };
    const { level, parent } = l.data;
    if ((level !== undefined && level >= 1) || !parent) return l.refresh ? { root: true, refresh: true } : { root: true };
    const next: StepResult = { next: { kind: 'jira-key', id: parent.key }, ...(l.refresh && { refresh: true as const }) };
    if (parent.summary !== undefined) next.summary = parent.summary;
    if (parent.level !== undefined && parent.level >= 1) next.nextIsRoot = true;
    return next;
  },
};

/** Jira's children of a parent (`parent = A`, jira.children query): lists an epic's tree top-down; never walked (EG-R8). */
const jiraChildren: HierarchySource = { name: 'jira.children', from: 'jira-key', to: 'jira-key', connectionKind: 'jira', provides: 'children' };

export const HIERARCHY_SOURCES: readonly HierarchySource[] = [jiraParent, jiraChildren];
export const MAX_WALK_STEPS = 8;

/**
 * EG-R5: `need` names the refs whose step had no answer yet (the own key or an ancestor), so the caller can fetch them;
 * on `unknown` (EG-R24), the ref whose failed lookup may be retried now, or on a cycle (R12-CYCLE) its stale answers
 * due a refetch (no `need`: nothing to ask yet). On a root
 * (R3-REPARENT), the refs whose stale answers are due a refetch: the root stands meanwhile (no hold), and a ticket
 * moved to another epic in Jira moves at the next refresh.
 */
export type WalkResult =
  | { root: Ref; path: Ref[]; summary?: string; via: string[]; need?: string[] } // path: own ref … root; via: source names used
  | { pending: true; need: string[] } | { unknown: true; need?: string[] };

const sameRef = (a: Ref, b: Ref) => a.kind === b.kind && a.id === b.id;

/**
 * Walk `ref` up to its root: at each ref, the first `parent` source (in `via` order when given, which also limits
 * the sources to those named; else registry order) whose `from` is the ref's kind. No such source: the ref is the
 * root. MAX_WALK_STEPS steps stop at the last good ref; a repeated ref is unknown (R12-CYCLE). A root of a kind other than `rootKind`,
 * or any unknown step, is unknown; any pending step is pending. `stop`: an ancestor it holds is the root (a restored
 * merge's key: its subtasks join it, R10-SUBTASKS); the own ref is never asked.
 */
export function walk(ref: Ref, o: { rootKind: RefKind; data: HierarchyData; via?: readonly string[];
  sources?: readonly HierarchySource[]; stop?: (ref: Ref) => boolean }): WalkResult {
  const all = (o.sources ?? HIERARCHY_SOURCES).filter((s) => s.provides === 'parent');
  const order = o.via ? o.via.flatMap((n) => all.filter((s) => s.name === n)) : all;
  const path: Ref[] = [ref];
  const via: string[] = [];
  let cur = ref;
  let summary: string | undefined;
  const refresh: string[] = [];
  for (let steps = 0; steps < MAX_WALK_STEPS; steps++) {
    const src = order.find((s) => s.from === cur.kind);
    if (!src?.step) break;
    if (!via.includes(src.name)) via.push(src.name);
    const r = src.step(cur, o.data);
    if ('pending' in r) return { pending: true, need: [cur.id] };
    if ('unknown' in r) return r.retry ? { unknown: true, need: [cur.id] } : { unknown: true };
    if (r.refresh) refresh.push(cur.id);
    if ('root' in r) break;
    // A repeated ref: a cycle, which only stale cached answers make (Jira's levels allow none). Each end would see the
    // other as its root, and the merge pass would merge them back and forth (R12-CYCLE): unknown, naming the stale
    // answers due a refetch (only those: a need nobody fetches would re-plan in a loop).
    if (path.some((p) => sameRef(p, r.next))) return refresh.length > 0 ? { unknown: true, need: refresh } : { unknown: true };
    path.push(r.next);
    cur = r.next;
    summary = r.summary;
    if (r.nextIsRoot || o.stop?.(cur)) break;
  }
  if (cur.kind !== o.rootKind) return { unknown: true };
  return { root: cur, path, ...(summary !== undefined && { summary }), via, ...(refresh.length > 0 && { need: refresh }) };
}
