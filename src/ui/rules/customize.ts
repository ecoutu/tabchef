import type { Config } from '../../core/types';
import type { Recipe, RecipeRef, Rule } from '../../core/lang/types';
import { sanitizeRuleId, userKey } from '../../core/config/migrate';
import { ruleOn } from '../../core/lang/compile';
import { builtinRecipes } from '../../recipes/load';
import { recipeBody, ruleRows } from './rows';
import { fullOrder } from './shared';

/**
 * The user rule "Customize" made from recipe rule `key`, or undefined (also for user keys). A heuristic, since copies
 * carry no marker: the id is `<recipeId>-<ruleId>` (sanitized) or that id with a `-N` suffix (copies made before
 * Customize became idempotent), AND the name starts with the recipe rule's name (params substituted) followed by
 * " (custom)", which is what customizeRule writes. An unrelated user rule that happens to have that id is not a copy,
 * and neither is a copy the user renamed (Customize then makes another).
 */
export function customizedCopy(
  c: Config,
  key: string,
  builtins: Record<string, Recipe> = builtinRecipes(),
): Rule | undefined {
  const slash = key.indexOf('/');
  if (slash <= 0 || key.startsWith('user/')) return undefined;
  const row = ruleRows(c, builtins).find((r) => r.key === key);
  if (!row) return undefined;
  const prefix = `${row.rule.name} (custom)`;
  const base = sanitizeRuleId(`${key.slice(0, slash)}-${key.slice(slash + 1)}`, new Set());
  const suffixed = new RegExp(`^${base.replace(/[-_]/g, '\\$&')}-\\d+$`);
  const isCopy = (r: Rule): boolean => r.name.startsWith(prefix);
  return c.rules.find((r) => r.id === base && isCopy(r)) ?? c.rules.find((r) => suffixed.test(r.id) && isCopy(r));
}

/**
 * "Customize": copies a recipe rule (params substituted) into a new user rule placed just above it, so the copy wins.
 * The id is `<recipeId>-<ruleId>` made unique (R38 pattern, sanitizeRuleId); `needs` is dropped (user rules declare
 * none, R44), and so is every `assignProject.rollUp` (older builds reject a config with one). One copy per recipe
 * rule: when customizedCopy finds one, nothing is added. Unknown keys, user keys and rows whose params fail → `c`.
 */
export function customizeRule(c: Config, key: string, builtins: Record<string, Recipe> = builtinRecipes()): Config {
  if (customizedCopy(c, key, builtins)) return c;
  const rows = ruleRows(c, builtins);
  const row = rows.find((r) => r.key === key);
  if (!row || row.kind !== 'recipe' || row.error) return c;
  const copy: Rule = JSON.parse(JSON.stringify(row.rule));
  delete copy.needs;
  // rollUp is recipe-only: builds before it reject a synced config whose user rule carries it (whole config lost).
  for (const a of copy.actions) if ('assignProject' in a) delete a.assignProject.rollUp;
  const id = sanitizeRuleId(`${row.recipeId}-${row.rule.id}`, new Set(c.rules.map((r) => r.id)));
  const rule: Rule = { ...copy, id, name: `${row.rule.name} (custom)`, enabled: row.on };
  const full = fullOrder(
    c,
    rows.map((r) => r.key),
  );
  const at = full.indexOf(key);
  const order = [...full.slice(0, at), userKey(id), ...full.slice(at)];
  return { ...c, rules: [...c.rules, rule], order };
}

/**
 * Turns one recipe rule on or off (R56): writes `ruleEnabled[ruleId]` on that recipe's ref, overriding the body's
 * `enabled` in either direction. Going back to the body default deletes the entry (and an empty map), so the config
 * stays minimal. Unknown recipes or rules → `c`.
 */
export function setRecipeRuleOn(
  c: Config,
  key: string,
  on: boolean,
  builtins: Record<string, Recipe> = builtinRecipes(),
): Config {
  const slash = key.indexOf('/');
  const recipeId = key.slice(0, slash);
  const ruleId = key.slice(slash + 1);
  const ref = slash > 0 ? c.recipes.find((r) => r.id === recipeId) : undefined;
  const raw = ref ? recipeBody(ref, builtins)?.rules.find((r) => r.id === ruleId) : undefined;
  if (!ref || !raw) return c;
  const map = { ...ref.ruleEnabled };
  if (on === ruleOn({}, raw))
    delete map[ruleId]; // back to the body default
  else map[ruleId] = on;
  const next: RecipeRef = { ...ref };
  delete next.ruleEnabled;
  if (Object.keys(map).length) next.ruleEnabled = map;
  return { ...c, recipes: c.recipes.map((r) => (r === ref ? next : r)) };
}
