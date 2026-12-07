// Jira epic grouping, follow-up (#324): which keys an epic card's linked-PR search covers. A GitHub key search costs
// two searches per key (buildKeySearchQuery), so an epic searches at most LINKED_KEY_CAP keys (spec "Search budget").
export const LINKED_KEY_CAP = 30;

/**
 * The keys an epic's linked-PR search covers: `epic` first, then `members` (the own keys of its current member tabs,
 * which it searches without its tree), then the other `tree` keys whose status category is not `done`
 * (an unknown category counts as not done), deduped, the first LINKED_KEY_CAP of them. `unsearched`: how many were
 * left out by the cap. Done children are skipped, so they are not counted.
 */
export function linkedSearchKeys(
  epic: string,
  members: string[],
  tree: { key: string; statusCategory?: string }[],
): { keys: string[]; unsearched: number } {
  const all = [...new Set([epic, ...members, ...tree.filter((i) => i.statusCategory !== 'done').map((i) => i.key)])];
  return { keys: all.slice(0, LINKED_KEY_CAP), unsearched: Math.max(0, all.length - LINKED_KEY_CAP) };
}

/**
 * The keys a project's linked-PR search covers (fetchLinked): with its epic's `tree`, linkedSearchKeys; else its key,
 * plus the own keys of its member tabs (`members`) when its recipe rolls up (`rollsUp`), deduped, uncapped.
 */
export function searchKeysOf(
  key: string,
  members: string[],
  rollsUp: boolean,
  tree?: { key: string; statusCategory?: string }[],
): { keys: string[]; unsearched: number } {
  if (tree) return linkedSearchKeys(key, members, tree);
  return { keys: rollsUp ? [...new Set([key, ...members])] : [key], unsearched: 0 };
}
