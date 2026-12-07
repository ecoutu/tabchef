import type { Config } from '../../../core/types';
import { validateConfig } from '../../../core/config/schema';
import { userKey } from '../../../core/config/migrate';
import { compileProgram } from '../../../core/lang/compile';
import type { Program, TabFacts } from '../../../core/lang/types';
import { previewChange, previewRule, type PreviewContext } from '../../../core/lang/preview';
import type { Request, Response } from '../protocol';
import type { HandlerDeps } from './deps';
import { fail, ok, type HandlerShared } from './shared';

/**
 * `cfg` compiled as the engine would run it: needs that are not granted pause their recipe / rule (ProgramCache's
 * paused set; for a recipe being enabled, requestNeeds has already run in the click).
 */
async function compileDraft(cfg: Config, d: NonNullable<HandlerDeps['preview']>): Promise<Program> {
  const first = compileProgram(cfg, d.builtins).program;
  const paused = new Set<string>();
  if (d.permissions)
    for (const [k, n] of Object.entries(first.needs)) if (!(await d.permissions.check(n)).ok) paused.add(k);
  return paused.size ? compileProgram(cfg, d.builtins, { paused }).program : first;
}

export async function runPreview(
  req: Extract<Request, { type: 'preview.change' }>,
  d: NonNullable<HandlerDeps['preview']>,
  { deps, now }: Pick<HandlerShared, 'deps' | 'now'>,
): Promise<Response> {
  const v = validateConfig(req.config);
  if (!v.ok) return fail('invalid config', v.errors);
  const [snap, current] = await Promise.all([deps.port.snapshot(), d.getProgram()]);
  const ctx = await d.planContext(snap, current);
  // Facts for the snapshot tab's URL: source data of a tab's previous page is not used (M3-R95).
  const urls = new Map(snap.tabs.map((t) => [t.id, t.pendingUrl || t.url]));
  const facts = (id: number): Partial<TabFacts> => d.facts?.(id, urls.get(id)) ?? {};
  /** The context with each side's own project overrides. */
  const sides = async (before: Program, after: Program, base: PreviewContext): Promise<PreviewContext> => {
    if (!d.projectOverrides) return base;
    const [b, a] = await Promise.all([d.projectOverrides(snap, before), d.projectOverrides(snap, after)]);
    return { ...base, overrides: b, afterOverrides: a };
  };
  if (req.only === undefined) {
    const draft = await compileDraft(v.config, d);
    return ok(previewChange(snap, current, draft, facts, await sides(current, draft, ctx), now()));
  }
  // Test one rule (previewRule): the draft with the rule turned on and live (R30 labels belong to Save previews),
  // against the current Program and the engine's context. Moves: the rule's share of what Save would do; rules above
  // it still get their tabs first, so a rule they fully catch moves none. Closes: what the rule would close.
  const only = req.only;
  const cfg: Config = {
    ...v.config,
    dryRun: false,
    rules: v.config.rules.map((r) => (userKey(r.id) === only ? { ...r, enabled: true, dryRun: false } : r)),
  };
  const p = await compileDraft(cfg, d);
  if (!p.rules.some((r) => r.key === only)) return fail('unknown rule');
  const after: Program = { ...p, rules: p.rules.map((r) => (r.key === only ? { ...r, dryRun: false } : r)) };
  return ok(previewRule(snap, current, after, only, facts, await sides(current, after, ctx), now()));
}
