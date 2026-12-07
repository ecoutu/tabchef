import type { Config } from '../../../core/types';
import { validateConfig } from '../../../core/config/schema';
import { compileProgram } from '../../../core/lang/compile';
import type { TabFacts } from '../../../core/lang/types';
import { explainTab, findShadowed } from '../../../core/lang/explain';
import type { ExplainView, Response, ShadowedRule } from '../protocol';
import type { HandlerDeps } from './deps';
import { fail, ok, type HandlerShared } from './shared';

/**
 * explain.tab: the stored config compiled with no paused set (paused rules stay listed, with their reason, R45) and
 * dry-run rules included (R48); explainTab decides who won. Reads the snapshot and the config only.
 */
export async function runExplain(
  tabId: number,
  d: NonNullable<HandlerDeps['explain']>,
  { deps, now }: Pick<HandlerShared, 'deps' | 'now'>,
): Promise<Response> {
  const snap = await deps.port.snapshot();
  const tab = snap.tabs.find((t) => t.id === tabId);
  if (!tab) return fail('tab not found');
  const p = compileProgram(await deps.store.get(), d.builtins).program;
  const paused: Record<string, string> = {};
  if (d.permissions) {
    for (const [k, n] of Object.entries(p.needs)) {
      const st = await d.permissions.check(n);
      if (!st.ok) paused[k] = st.reason ?? 'Paused';
    }
  }
  const opener = tab.openerTabId !== undefined ? snap.tabs.find((t) => t.id === tab.openerTabId) : undefined;
  const groupTitle = tab.groupId !== -1 ? snap.groups.find((g) => g.id === tab.groupId)?.title : undefined;
  const extra = d.facts?.(tabId, tab.pendingUrl || tab.url) ?? {};
  const facts: TabFacts = { ...extra, tab, ...(opener && { opener }), ...(groupTitle !== undefined && { groupTitle }) };
  const view: ExplainView = {
    tab: {
      id: tab.id,
      title: tab.title,
      url: tab.pendingUrl || tab.url,
      ...(groupTitle !== undefined && { groupTitle }),
    },
    hasPageFacts: facts.page !== undefined,
    rules: explainTab(p, facts, now(), paused),
  };
  return ok(view);
}

export async function runShadowed(
  config: unknown,
  d: NonNullable<HandlerDeps['explain']>,
  deps: Pick<HandlerDeps, 'store'>,
): Promise<Response> {
  let cfg: Config;
  if (config === undefined) cfg = await deps.store.get();
  else {
    const v = validateConfig(config);
    if (!v.ok) return fail('invalid config', v.errors);
    cfg = v.config;
  }
  const p = compileProgram(cfg, d.builtins).program;
  const names = new Map(p.rules.map((r) => [r.key, r.rule.name]));
  return ok(findShadowed(p).map((x): ShadowedRule => ({ ...x, name: names.get(x.shadowedBy) ?? x.shadowedBy })));
}
