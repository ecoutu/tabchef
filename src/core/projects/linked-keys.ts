// Jira epic grouping, follow-up (#324): which keys an epic card's linked-PR search covers. A GitHub key search costs
// two searches per key (buildKeySearchQuery), so an epic searches at most LINKED_KEY_CAP keys (spec "Search budget").
import type { JiraIssue } from '../sources/types';

export const LINKED_KEY_CAP = 30;

/**
 * The keys an epic's linked-PR search covers: `epic` first, then `members` (the keys it searched without its tree: own
 * keys of its open tabs, then its sticky linked keys), then the other `tree` keys whose status category is not `done`
 * (an unknown category counts as not done), deduped, the first LINKED_KEY_CAP of them. `unsearched`: how many were
 * left out by the cap. Done children are skipped, so they are not counted.
 */
export function linkedSearchKeys(epic: string, members: string[], tree: Pick<JiraIssue, 'key' | 'statusCategory'>[]): { keys: string[]; unsearched: number } {
  const all = [...new Set([epic, ...members, ...tree.filter((i) => i.statusCategory !== 'done').map((i) => i.key)])];
  return { keys: all.slice(0, LINKED_KEY_CAP), unsearched: Math.max(0, all.length - LINKED_KEY_CAP) };
}
