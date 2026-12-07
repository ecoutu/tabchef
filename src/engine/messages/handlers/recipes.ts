import type { Config } from '../../../core/types';
import { compileProgram, conflictingRecipes, paramProblem } from '../../../core/lang/compile';
import type { Recipe, RecipeRef } from '../../../core/lang/types';
import { configRev } from '../../config-rev';
import { effectiveNeeds } from '../../permissions';
import type { RecipeListItem, Request, Response } from '../protocol';
import type { HandlerDeps } from './deps';
import { Conflict, fail, ok } from './shared';

/** The recipe `id` compiled as if enabled with `over` applied: its needs, its rules' own needs and its compile errors. */
function compileRecipe(cfg: Config, id: string, builtins: Record<string, Recipe>, over: Partial<RecipeRef> = {}) {
  const recipes = cfg.recipes.map((r) => (r.id === id ? { ...r, enabled: true, ...over } : r));
  const { program, errors } = compileProgram({ ...cfg, recipes }, builtins);
  const own = errors.filter((e) => e.key === id || e.key.startsWith(`${id}/`)).map((e) => `${e.key}: ${e.error}`);
  const rules = Object.entries(program.needs).filter(([k]) => k.startsWith(`${id}/`));
  return { program, needs: program.needs[id] ?? { origins: [], permissions: [] }, rules, errors: own };
}

/**
 * Changes one recipe ref in a single store update (conflict when `baseRev` is stale or the ref is gone); `disable`
 * names recipes turned off in the same update (those conflicting with an enabled one, M3-R17).
 */
async function updateRecipe(
  deps: Pick<HandlerDeps, 'store'>,
  id: string,
  baseRev: string | undefined,
  fn: (r: RecipeRef) => RecipeRef,
  disable?: (cur: Config) => string[],
): Promise<Response> {
  try {
    await deps.store.update((cur) => {
      if (baseRev !== undefined && configRev(cur) !== baseRev) throw new Conflict();
      if (!cur.recipes.some((r) => r.id === id)) throw new Conflict();
      const off = disable?.(cur) ?? [];
      return {
        ...cur,
        recipes: cur.recipes.map((r) => (r.id === id ? fn(r) : off.includes(r.id) ? { ...r, enabled: false } : r)),
      };
    });
  } catch (e) {
    if (e instanceof Conflict) return fail('conflict');
    throw e;
  }
  return ok(null);
}

export async function runRecipes(
  req: Extract<Request, { type: `recipes.${string}` }>,
  d: NonNullable<HandlerDeps['recipes']>,
  deps: Pick<HandlerDeps, 'store'>,
): Promise<Response> {
  const cfg = await deps.store.get();
  const bodyOf = (r: RecipeRef): Recipe | undefined =>
    r.source === 'builtin' ? (Object.hasOwn(d.builtins, r.id) ? d.builtins[r.id] : undefined) : r.body;
  if (req.type === 'recipes.list') {
    const recipes: RecipeListItem[] = [];
    for (const r of cfg.recipes) {
      const body = bodyOf(r);
      const { program, needs, rules } = compileRecipe(cfg, r.id, d.builtins);
      const ruleItems: RecipeListItem['rules'] = {};
      for (const [k, n] of rules) ruleItems[k] = { needs: effectiveNeeds(n), status: await d.permissions.check(n) };
      const levels = await d.permissions.levels(program, r.id);
      recipes.push({
        id: r.id,
        source: r.source,
        enabled: r.enabled,
        params: r.params,
        name: body?.name ?? r.id,
        description: body?.description ?? '',
        paramDefs: body?.params ?? {},
        needs: effectiveNeeds(needs),
        status: await d.permissions.check(needs),
        rules: ruleItems,
        ...(levels && { levels }),
      });
    }
    return ok({ recipes, rev: configRev(cfg) });
  }
  const ref = cfg.recipes.find((r) => r.id === req.id);
  if (!ref) return fail('unknown recipe');
  /** Each given param against its ParamDef (unknown names too); values that fail only where they land are compile errors. */
  const paramErrors = (r: RecipeRef, params: Record<string, unknown>): string[] => {
    const defs = bodyOf(r)?.params ?? {};
    const errors: string[] = [];
    for (const [name, v] of Object.entries(params)) {
      const def = Object.hasOwn(defs, name) ? defs[name] : undefined;
      const m = def ? paramProblem(def, v) : undefined;
      if (!def) errors.push(`unknown param: ${name}`);
      else if (m) errors.push(`param ${name}: ${m}`);
    }
    return errors;
  };
  switch (req.type) {
    case 'recipes.enable': {
      if (req.params !== undefined) {
        const errors = paramErrors(ref, req.params);
        if (errors.length) return fail('invalid params', errors);
      }
      const over = req.params !== undefined ? { params: req.params } : {};
      // M3-R17: enabling a recipe turns off the enabled recipes it conflicts with, in the same update.
      const conflicting = (c: Config) => conflictingRecipes(c, req.id, d.builtins);
      const off = conflicting(cfg);
      const base = off.length
        ? { ...cfg, recipes: cfg.recipes.map((r) => (off.includes(r.id) ? { ...r, enabled: false } : r)) }
        : cfg;
      const { needs, errors } = compileRecipe(base, req.id, d.builtins, over);
      if (errors.length) return fail(req.params !== undefined ? 'invalid params' : 'invalid recipe', errors);
      // R5: only recipe-level needs gate the enable; an unmet rule-level need pauses that rule after enabling.
      if (!(await d.permissions.check(needs)).ok) return fail('missing permissions');
      return updateRecipe(
        deps,
        req.id,
        req.baseRev,
        (r) => ({ ...r, enabled: true, ...(req.params !== undefined && { params: { ...req.params } }) }),
        conflicting,
      );
    }
    case 'recipes.disable':
      return updateRecipe(deps, req.id, req.baseRev, (r) => ({ ...r, enabled: false }));
    case 'recipes.setParams': {
      const errors = paramErrors(ref, req.params);
      if (errors.length) return fail('invalid params', errors);
      // Values valid alone may still fail where they land (e.g. braces in a template, R37).
      const compiled = compileRecipe(cfg, req.id, d.builtins, { params: req.params });
      if (compiled.errors.length) return fail('invalid params', compiled.errors);
      return updateRecipe(deps, req.id, req.baseRev, (r) => ({ ...r, params: { ...req.params } }));
    }
  }
}
