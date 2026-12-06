// Jira epic grouping: the project key a candidate joins, rolled up to its hierarchy root (spec "Where the roll-up
// runs"). Pure: the walk is the engine's, over one cache snapshot.
import type { ProjectCandidate } from '../lang/evaluate';
import type { Ref, WalkResult } from '../sources/hierarchy';

/**
 * The key a candidate joins: `own` (its key), `rolled` (its root's, with the walk's summary), `pending` or `unknown`
 * (own key for now). `need`: the keys to look up (pending, or EG-R24 an `unknown` whose failed lookup may be retried,
 * or R3-REPARENT an `own`/`rolled` root walk's stale answers due a refetch: no hold).
 */
export interface KeyFor { key: string; summary?: string; state: 'own' | 'rolled' | 'pending' | 'unknown'; need?: string[] }

/**
 * The project key candidate `c` (of recipe `recipeId`) joins. Without `c.rollUp` or a `walk`: its own key. An own key
 * whose project is archived, or marked `noRollUp` (a restored merge), stops the roll-up (the walk is not asked); an
 * ancestor's `noRollUp` stops the walk there (R10-SUBTASKS). Else the walk's root (`rolled`, unless the root is the own
 * key), the own key while it is `pending`, or while it is `unknown` (with the walk's `need` when a failed lookup may be
 * retried, EG-R24).
 * The single place a per-key override (spec option C) goes later.
 */
export function projectKeyFor(c: ProjectCandidate, recipeId: string, o: {
  walk?: (ref: Ref, via?: readonly string[], stop?: (ref: Ref) => boolean) => WalkResult;
  /** Project ids of the archived projects. */
  archived?: ReadonlySet<string>;
  /** Project ids of the stored projects with `noRollUp`. */
  noRollUp: ReadonlySet<string>;
}): KeyFor {
  const own: KeyFor = { key: c.key, state: 'own' };
  if (!c.rollUp || !o.walk) return own;
  const id = `${recipeId}:${c.key}`;
  if (o.archived?.has(id) || o.noRollUp.has(id)) return own;
  // An ancestor marked noRollUp is the root (R10-SUBTASKS): a restored story's subtasks join it, not its epic.
  const w = o.walk({ kind: c.rollUp.kind, id: c.key }, c.rollUp.via, (r) => o.noRollUp.has(`${recipeId}:${r.id}`));
  if ('pending' in w) return { key: c.key, state: 'pending', need: w.need };
  if ('unknown' in w) return { key: c.key, state: 'unknown', ...(w.need && { need: w.need }) };
  const need = w.need && { need: w.need };
  if (w.root.id === c.key) return { ...own, ...need };
  return { key: w.root.id, ...(w.summary !== undefined && { summary: w.summary }), state: 'rolled', ...need };
}
