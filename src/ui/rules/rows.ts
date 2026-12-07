import type { Config } from '../../core/types';
import type { Cond, Recipe, RecipeRef, Rule } from '../../core/lang/types';
import { userKey } from '../../core/config/migrate';
import { ruleOn, substitute } from '../../core/lang/compile';
import { builtinRecipes } from '../../recipes/load';
import { fullOrder, own } from './shared';

// The Rules page (M2 T15) lists user rules and the rules of enabled recipes in one priority order (`order`). User
// rules are edited in a form (ruleForm) or as YAML (ruleToYaml / yamlToRule), toggled per rule; a rule the form
// cannot show is a read-only summary (ruleSummary) with "Edit in YAML". Recipe rules are read-only rows: they can be
// reordered, tested and customized (copied into a user rule), not edited. Display order = priority = `order`.

// ---- M2 T15: rows across user and recipe rules ----

/** A row of the Rules page: a user rule, or a rule of an enabled recipe (params substituted; `error` if that fails). */
export type RuleRow =
  | { key: string; kind: 'user'; rule: Rule }
  | {
      key: string;
      kind: 'recipe';
      recipeId: string;
      recipeName: string;
      rule: Rule;
      error?: string;
      /** Effective state: ruleOn (R56/R57), the same rule compileProgram uses. */
      on: boolean;
    };

/** The body of a recipe ref: the built-in, or the user recipe's own body. */
export function recipeBody(ref: RecipeRef, builtins: Record<string, Recipe>): Recipe | undefined {
  return ref.source === 'builtin' ? (own(builtins, ref.id) ? builtins[ref.id] : undefined) : ref.body;
}

/** Param values of a recipe as compileProgram resolves them: the user's value, else the default. */
export function paramValues(body: Recipe, params: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, def] of Object.entries(body.params ?? {}))
    out[name] = own(params, name) ? params[name] : def.default;
  return out;
}

/** Every row, in priority order: keys named in `order` first, then the rest (user rules, then recipe rules). */
export function ruleRows(c: Config, builtins: Record<string, Recipe> = builtinRecipes()): RuleRow[] {
  const rows: RuleRow[] = c.rules.map((rule) => ({ key: userKey(rule.id), kind: 'user', rule }));
  for (const ref of c.recipes) {
    const body = ref.enabled ? recipeBody(ref, builtins) : undefined;
    if (!body) continue;
    const values = paramValues(body, ref.params);
    for (const raw of body.rules) {
      const on = ruleOn(ref, raw);
      const row: RuleRow = {
        key: `${ref.id}/${raw.id}`,
        kind: 'recipe',
        recipeId: ref.id,
        recipeName: body.name,
        rule: raw,
        on,
      };
      try {
        row.rule = substitute(raw, values) as Rule;
      } catch (e) {
        row.error = e instanceof Error ? e.message : String(e);
      }
      rows.push(row);
    }
  }
  const byKey = new Map(rows.map((r) => [r.key, r]));
  const out: RuleRow[] = [];
  for (const k of c.order) {
    const r = byKey.get(k);
    if (r) {
      out.push(r);
      byKey.delete(k);
    }
  }
  return [...out, ...byKey.values()];
}

/** Non-empty pageText needles of a `pageText` value (what the evaluator searches for; core/lang/cond.ts). */
const needlesOf = (v: unknown): string[] =>
  (Array.isArray(v) ? v : [v]).filter((n): n is string => typeof n === 'string' && n !== '');

/**
 * Why `c` can never match any tab, or undefined: a URL condition with no patterns, a pageText condition with no
 * (non-empty) needles, an `opener` whose condition can never match, or a combination that needs one of these.
 */
function neverReason(c: Cond): string | undefined {
  if (typeof c !== 'object' || c === null) return undefined;
  if ('url' in c) return (Array.isArray(c.url) ? c.url.length === 0 : c.url === '') ? 'no URL patterns' : undefined;
  if ('pageText' in c) return needlesOf(c.pageText).length === 0 ? 'no patterns' : undefined;
  if ('opener' in c) return neverReason(c.opener); // the opener tab is evaluated against the same condition
  if ('all' in c) {
    for (const x of c.all) {
      const why = neverReason(x);
      if (why) return why;
    }
    return undefined;
  }
  if ('any' in c) {
    if (c.any.length === 0) return 'no conditions';
    const whys = c.any.map(neverReason);
    if (whys.some((w) => w === undefined)) return undefined;
    return new Set(whys).size === 1 ? whys[0] : 'no patterns';
  }
  return undefined; // `not` of a never-matching condition always matches; other conditions depend on the tab
}

/** Why `r` can never match a tab, or undefined: e.g. a recipe rule whose URL or page text list param was left empty. */
export function inactiveReason(r: Rule): string | undefined {
  return neverReason(r.match);
}

/**
 * A run of consecutive rows on the Rules page shown under one collapsible header: rows of one recipe (`kind: 'recipe'`,
 * `id` the recipe id) or user rows of one section (`kind: 'section'`, `id` the section id).
 */
export interface RuleRun {
  kind: 'recipe' | 'section';
  id: string;
  start: number;
  keys: string[];
}

/**
 * Each row's run, by row index: consecutive recipe rows of the same recipe share one, and so do consecutive user rows
 * of the same section (`sectionOf`, by rule id). A row with neither ends any run and has none.
 */
export function ruleRuns(
  rows: readonly RuleRow[],
  sectionOf: (ruleId: string) => string | undefined = () => undefined,
): Map<number, RuleRun> {
  const out = new Map<number, RuleRun>();
  let run: RuleRun | undefined;
  rows.forEach((r, i) => {
    const kind = r.kind === 'recipe' ? 'recipe' : 'section';
    const id = r.kind === 'recipe' ? r.recipeId : sectionOf(r.rule.id);
    if (id === undefined) {
      run = undefined;
      return;
    }
    if (!run || run.kind !== kind || run.id !== id) run = { kind, id, start: i, keys: [] };
    run.keys.push(r.key);
    out.set(i, run);
  });
  return out;
}

/** `full` with the slots of the shown keys refilled in the sequence `shown` (other entries keep their places). */
function refill(full: string[], shown: string[]): string[] {
  const set = new Set(shown);
  const queue = [...shown];
  return full.map((k) => (set.has(k) ? queue.shift()! : k));
}

/**
 * Moves the row `fromKey` (user or recipe rule key) to display position `toIndex`. Operates on `order` only: missing
 * shown keys are written into it (same priority compileProgram gives them), then the shown keys' slots are refilled.
 * Entries not shown (rules of disabled recipes) keep their places. Unknown key, same place or out of range → `c`.
 */
export function reorder(
  c: Config,
  fromKey: string,
  toIndex: number,
  builtins: Record<string, Recipe> = builtinRecipes(),
): Config {
  const shown = ruleRows(c, builtins).map((r) => r.key);
  const from = shown.indexOf(fromKey);
  if (from < 0 || from === toIndex || toIndex < 0 || toIndex >= shown.length) return c;
  const next = shown.slice();
  next.splice(from, 1);
  next.splice(toIndex, 0, fromKey);
  return { ...c, order: trimDefaultTail(c, shown, refill(fullOrder(c, shown), next)) };
}

/**
 * Moves the shown rows `keys` as one contiguous block, in their display order, to just before the shown row
 * `beforeKey` (`null` = the end); a split block is gathered. Same `order` path as reorder: entries not shown keep
 * their slots. No shown key in `keys`, `beforeKey` unknown or one of `keys`, or no change → `c`.
 */
export function moveBlock(
  c: Config,
  keys: string[],
  beforeKey: string | null,
  builtins: Record<string, Recipe> = builtinRecipes(),
): Config {
  const shown = ruleRows(c, builtins).map((r) => r.key);
  const set = new Set(keys);
  const block = shown.filter((k) => set.has(k));
  if (!block.length || (beforeKey !== null && (set.has(beforeKey) || !shown.includes(beforeKey)))) return c;
  const rest = shown.filter((k) => !set.has(k));
  const at = beforeKey === null ? rest.length : rest.indexOf(beforeKey);
  const next = [...rest.slice(0, at), ...block, ...rest.slice(at)];
  if (next.every((k, i) => k === shown[i])) return c;
  return { ...c, order: trimDefaultTail(c, shown, refill(fullOrder(c, shown), next)) };
}

/**
 * The moveBlock `beforeKey` that moves the unit starting at row `start` past one adjacent unit, where a whole run
 * (`runs`, ruleRuns) or a single row counts as one unit. `null` = the end. A unit already first gets its own first
 * key, which moveBlock leaves unchanged.
 */
export function neighborUnit(
  rows: readonly RuleRow[],
  runs: Map<number, RuleRun>,
  start: number,
  dir: 'up' | 'down',
): string | null {
  const unitLength = (i: number): number => (runs.get(i)?.start === i ? runs.get(i)!.keys.length : 1);
  if (dir === 'up') {
    if (start <= 0) return rows[start]?.key ?? null;
    return rows[runs.get(start - 1)?.start ?? start - 1]!.key;
  }
  const next = start + unitLength(start);
  return rows[next + unitLength(next)]?.key ?? null;
}

/**
 * Drops the keys `order` gained when they still sit at its end in their default sequence: compileProgram appends
 * missing keys in that same sequence, so the result means the same and `order` only grows when it must.
 */
function trimDefaultTail(c: Config, shown: string[], order: string[]): string[] {
  const have = new Set(c.order);
  const added = shown.filter((k) => !have.has(k));
  const tail = order.slice(order.length - added.length);
  return added.length && tail.every((k, i) => k === added[i]) ? order.slice(0, order.length - added.length) : order;
}
