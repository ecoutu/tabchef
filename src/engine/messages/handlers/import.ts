import type { Config, GroupRule } from '../../../core/types';
import { ruleTitleProblems, validateConfig } from '../../../core/config/schema';
import { groupRuleToRule, sanitizeRuleId, userKey } from '../../../core/config/migrate';
import { importAutoGroupTabs } from '../../../core/import/auto-group-tabs';
import { mergeDedupe } from '../../../core/import/merge';
import { importTabDeduper } from '../../../core/import/tab-deduper';
import { applyCollapse, suggestCollapse, type CollapseSuggestion } from '../../../core/lang/collapse';
import type { Recipe, Rule } from '../../../core/lang/types';
import { configRev } from '../../config-rev';
import type { ImportPreview, ImportSource, Request, Response } from '../protocol';
import type { HandlerDeps } from './deps';
import { Conflict, fail, MAX_IMPORT_BYTES, ok } from './shared';

/**
 * Imported rules as v2 rules, with ids mapped to the v2 pattern and unique among `current`'s rules (as import.apply
 * stores them), and the collapse suggestions on them (D27). Deterministic in its input, so import.apply re-derives
 * exactly the suggestions the preview showed for the same baseRev; a client-sent rule is never used.
 */
function importedRules(
  rules: GroupRule[],
  current: Config,
  builtins: Record<string, Recipe> | undefined,
): { rules: Rule[]; collapse: CollapseSuggestion[] } {
  const ids = new Set(current.rules.map((r) => r.id));
  const out = rules.map((r) => groupRuleToRule(r, sanitizeRuleId(r.id, ids)));
  const tableNames = (t: unknown) => (typeof t === 'object' && t !== null ? Object.keys(t) : []);
  const tables = [
    ...tableNames(current.tables),
    ...(Array.isArray(current.recipes) ? current.recipes : []).flatMap((ref) => tableNames(ref?.body?.tables)),
    ...Object.values(builtins ?? {}).flatMap((b) => tableNames(b?.tables)),
  ];
  return { rules: out, collapse: suggestCollapse(out, { ids, tables }) };
}

type ImportBase = Omit<ImportPreview, 'config'>;

/**
 * The config import.apply stores for `imp` on top of `cur` with the chosen collapse suggestions (re-derived here, never
 * client-sent), with its validation errors; `unknownCollapse` when an index names no suggestion. Shared by
 * import.preview (whose `config` the UI previews) and import.apply, so both describe the same change.
 */
function importNext(
  imp: ImportBase,
  cur: Config,
  collapse: number[] | undefined,
  builtins: Record<string, Recipe> | undefined,
): { next: Config; added: number; invalid?: string[] } | { unknownCollapse: true } {
  // Imported ids are mapped to the v2 id pattern, unique among the user rules; keys append to order.
  // Chosen collapse suggestions (T19) are re-derived from the same input and replace their runs in place.
  const derived = importedRules(imp.rules, cur, builtins);
  const chosen = [...new Set(collapse ?? [])].sort((a, b) => a - b).map((i) => derived.collapse[i]);
  if (chosen.some((c) => c === undefined)) return { unknownCollapse: true };
  const { rules, tables } = applyCollapse(derived.rules, cur.tables ?? {}, chosen as CollapseSuggestion[]);
  const next: Config = {
    ...cur,
    rules: [...cur.rules, ...rules],
    order: [...new Set([...cur.order, ...rules.map((r) => userKey(r.id))])],
    ...(chosen.length > 0 && { tables }),
    dedupe: mergeDedupe(cur.dedupe, imp.dedupe).merged,
  };
  const v = validateConfig(next);
  return { next, added: rules.length, ...(!v.ok && { invalid: v.errors }) };
}

async function runImport(
  source: ImportSource,
  data: unknown,
  current: Config,
  builtins?: Record<string, Recipe>,
): Promise<ImportBase> {
  if ((JSON.stringify(data) ?? '').length > MAX_IMPORT_BYTES) throw new Error('Import data too large (max 5 MB)');
  const raw =
    source === 'auto-group-tabs'
      ? { dedupe: {}, ...(await importAutoGroupTabs(data)) }
      : { rules: [] as GroupRule[], ...importTabDeduper(data) };
  const skipped: string[] = [];
  const rules = raw.rules.filter((x) => {
    const problems = ruleTitleProblems(groupRuleToRule(x));
    if (problems.length)
      skipped.push(`Rule "${x.group.title}" skipped: ${problems.map((m) => `title ${m}`).join('; ')}.`);
    return problems.length === 0;
  });
  const r = { ...raw, rules };
  const titles = new Set(current.rules.flatMap((x) => x.actions.flatMap((a) => ('group' in a ? [a.group.title] : []))));
  const warnings = [
    ...r.warnings,
    ...skipped,
    ...r.rules.filter((x) => titles.has(x.group.title)).map((x) => `Already have a rule titled "${x.group.title}"`),
  ];
  return {
    ...r,
    warnings,
    changes: mergeDedupe(current.dedupe, r.dedupe).changes,
    collapse: importedRules(r.rules, current, builtins).collapse,
  };
}

/** import.preview / import.apply. `importBuiltins`: the built-in recipe bodies, when wired (see createHandler). */
export async function runImportRequest(
  req: Extract<Request, { type: `import.${string}` }>,
  deps: Pick<HandlerDeps, 'store'>,
  importBuiltins: () => Record<string, Recipe> | undefined,
): Promise<Response> {
  switch (req.type) {
    case 'import.preview': {
      const current = await deps.store.get();
      const imp = await runImport(req.source, req.data, current, importBuiltins());
      const n = importNext(imp, current, req.collapse, importBuiltins());
      if ('unknownCollapse' in n) return fail('unknown collapse suggestion');
      return ok({ ...imp, config: n.next });
    }
    case 'import.apply': {
      const current = await deps.store.get();
      const imp = await runImport(req.source, req.data, current, importBuiltins());
      if (imp.rules.length === 0 && Object.keys(imp.dedupe).length === 0)
        return fail('nothing to import', imp.warnings);
      if (req.baseRev !== configRev(current)) return fail('conflict');
      let added = 0;
      let invalid: string[] | undefined;
      let unknownCollapse = false;
      try {
        await deps.store.update((cur) => {
          if (configRev(cur) !== req.baseRev) throw new Conflict();
          const n = importNext(imp, cur, req.collapse, importBuiltins());
          if ('unknownCollapse' in n) {
            unknownCollapse = true;
            throw new Conflict();
          }
          if (n.invalid) {
            invalid = n.invalid;
            throw new Conflict();
          }
          added = n.added;
          return n.next;
        });
      } catch (e) {
        if (!(e instanceof Conflict)) throw e;
        if (unknownCollapse) return fail('unknown collapse suggestion');
        return invalid ? fail('invalid config', invalid) : fail('conflict');
      }
      return ok({ rules: added });
    }
  }
}
