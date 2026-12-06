// Jira epic grouping, the engine half (spec "Where the roll-up runs"): the resolver's roll-up input (the walk over the
// source cache, the 3 s hold) and the lookups a pass leaves pending.
import type { Program } from '../../core/lang/types';
import type { ResolveInput } from '../../core/projects/resolve';
import { walk } from '../../core/sources/hierarchy';
import type { Snapshot } from '../../core/types';
import { isJiraTicketTab } from '../../core/url/jira-ticket';
import { KEY_RE } from '../sources/helpers';
import type { ProjectContext } from './context';
import { hostOf, urlOf } from './helpers';

/**
 * The resolver's `rollUp` for `program` over `snap`, or undefined when no recipe rolls up (toggle off: the cache is
 * never read). `walk` reads the jira.issue cache through SourceService.jiraHierarchy (EG-R6: read when asked, so build
 * this right before the synchronous pass) and ends on a Jira key; a Jira ticket tab (its page, or a board with it
 * in its popup) on another host than the connection's site is unknown (EG-R7, M3-R110), so it keeps its own key with
 * nothing queued and no hold. `site` and `offSite` (that test) let the resolver vouch for prefixes on the connection's
 * site only (EG-R70). `hold`: the live pass's RollUpHold; previews pass none.
 */
export async function rollUpInput(ctx: ProjectContext, program: Program, snap: Snapshot, o: { hold: boolean }): Promise<ResolveInput['rollUp']> {
  if (!program.rollUp || Object.keys(program.rollUp).length === 0) return undefined;
  const site = await ctx.deps.sources.jiraSite();
  const data = await ctx.deps.sources.jiraHierarchy();
  const tabs = new Map(snap.tabs.map((t) => [t.id, t]));
  const h = o.hold ? ctx.deps.rollUpHold : undefined;
  const offSite = (tabId: number, key: string): boolean => {
    const t = tabs.get(tabId);
    const url = t && urlOf(t);
    return url !== undefined && isJiraTicketTab(url, key) && hostOf(url) !== site;
  };
  return {
    walk: (ref, via, tabId) => {
      const t = tabs.get(tabId);
      const url = t && urlOf(t);
      if (url !== undefined && isJiraTicketTab(url, ref.id) && hostOf(url) !== site) return { unknown: true };
      return walk(ref, { rootKind: 'jira-key', data, ...(via && { via }) });
    },
    ...(site !== undefined && { site }),
    offSite,
    ...(h && { hold: (tabId: number) => h.hold(tabId) }),
  };
}

/**
 * Queues the lookups a live pass left pending (the resolver's rollUpPending: EG-R5 pending walks, EG-R24 retryable
 * failed ones), never awaited: queueHierarchy waits behind a running source refresh, and this runs under
 * ProjectContext.serial. Once they settle, one re-plan: an ancestor's answer is no open tab's data, so the
 * SourceService's onUpdated alone would not re-plan; when it does re-plan too, the reconciler's debounce makes the two
 * one pass. Keys the service cannot fetch are left out, so a key that stays pending never re-plans in a loop. Nor
 * does a lookup the background budget refused (R5-FOREGROUND): no re-plan, and the next pass asks again.
 */
export function afterPass(ctx: ProjectContext, pending: ReadonlySet<string>): void {
  const keys = [...pending].filter((k) => KEY_RE.test(k));
  if (keys.length === 0) return;
  ctx.deps.sources.queueHierarchy(keys).then(
    (sent) => { if (sent) ctx.deps.schedule?.('sourceUpdated'); },
    (e: unknown) => { console.warn('[tabchef] epic lookup failed', e); },
  );
}
