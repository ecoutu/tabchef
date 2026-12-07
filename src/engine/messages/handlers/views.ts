import { tabUrl } from '../../../core/dedupe/find';
import { isSuggestionsView, readViews, samePage, type ViewsDeps } from '../../views';
import { refreshBadge } from '../badge';
import type { Request, Response } from '../protocol';
import { fail, ok, type HandlerShared } from './shared';

/** The recently-closed reason of a close from a recipe view (`<recipeId>/<viewId>`); default: the view's tab name. */
const VIEW_CLOSE_REASONS: Record<string, string> = { 'merged-prs/merged': 'merged-pr' };

/** views.list / view.* : the listed views (or only `only`), computed from the snapshot, Program and stored config. */
async function listViews(
  { deps, now, dupesData }: Pick<HandlerShared, 'deps' | 'now' | 'dupesData'>,
  d: ViewsDeps,
  only?: string,
) {
  const [snap, config] = await Promise.all([deps.port.snapshot(), deps.store.get()]);
  return {
    snap,
    views: await readViews(d, {
      snap,
      config,
      now: now(),
      dupes: () => dupesData(snap),
      ...(only !== undefined && { only }),
    }),
  };
}

/**
 * view.close / view.keep: user-initiated (R50: they apply under global dry run too), only on a row of that view.
 * view.close with `tabs` is close-all (M3-R76): each tab goes through the same checks, and a refused one is skipped.
 */
async function runViewAction(
  req: Extract<Request, { type: 'view.close' | 'view.keep' }>,
  d: ViewsDeps,
  h: HandlerShared,
): Promise<Response> {
  const { deps, now, never, badgeDeps } = h;
  await deps.beforeClose?.();
  const { snap, views } = await listViews(h, d, req.viewId);
  const v = views[0];
  if (!v) return fail('unknown view');
  const all = 'tabs' in req;
  const allowed =
    req.type === 'view.keep'
      ? v.summary.actions.includes('keep')
      : all
        ? v.summary.actions.includes('close-all')
        : v.summary.actions.some((a) => a === 'close' || a === 'close-all');
  if (!allowed) return fail('action not allowed');
  const p = await d.getProgram();
  /** One row's action; the refusal as an error, or undefined once done. */
  const actOn = async (tabId: number, url: string | undefined): Promise<string | undefined> => {
    const tab = snap.tabs.find((t) => t.id === tabId);
    // R61: act only on the page the row was for. A suggestion made for another page, or a row the popup showed at
    // another URL, means the tab navigated (its suggestion may not be cleared yet): refuse, never act on the new page.
    const stale =
      tab !== undefined &&
      ((url !== undefined && !samePage(url, tabUrl(tab), p)) ||
        (v.view.recipeId === 'finished' &&
          d.closes?.suggestions().some((x) => x.tabId === tab.id && !samePage(x.url, tabUrl(tab), p))));
    if (stale) return 'tab has navigated';
    const row = v.data.kind === 'list' ? v.data.rows.find((r) => r.tabId === tabId) : undefined;
    if (!row || !tab) return 'not in view';
    if (req.type === 'view.keep') {
      if (!row.suggested || !d.closes) return 'not in view';
      await d.closes.exempt(tab.id, row.url);
      return undefined;
    }
    const why = never(tab);
    if (why) return why === 'pinned' ? 'tab is pinned' : 'tab is locked';
    if (!row.suggested && deps.isFormEdited?.(tab.id)) return 'tab has unsaved form edits';
    const at = now();
    const groupTitle = tab.groupId !== -1 ? snap.groups.find((g) => g.id === tab.groupId)?.title : undefined;
    await deps.port.closeTab(tab.id);
    deps.recentlyClosed.add({
      url: row.url,
      title: tab.title,
      windowId: tab.windowId,
      tabId: tab.id,
      reason: row.reason ?? VIEW_CLOSE_REASONS[`${v.view.recipeId}/${v.view.id}`] ?? v.view.tab,
      at,
      ...(row.ruleKey !== undefined && { ruleId: row.ruleKey }),
      ...(groupTitle !== undefined && { groupTitle }),
    });
    deps.whyLog.add({
      tabId: tab.id,
      action: 'view-close',
      detail: `Closed from the popup's ${v.view.tab} view`,
      at,
      ...(row.ruleKey !== undefined && { ruleId: row.ruleKey }),
    });
    return undefined;
  };
  if (!('tabs' in req)) {
    const err = await actOn(req.tabId, req.url);
    if (err) return fail(err);
    await refreshBadge(badgeDeps);
    return ok(null);
  }
  let closed = 0;
  let skipped = 0;
  for (const t of req.tabs) {
    let err: string | undefined;
    try {
      err = await actOn(t.tabId, t.url);
    } catch (e) {
      console.warn(`[tabchef] close-all: closing tab ${t.tabId} failed; skipped`, e); // e.g. the tab closed meanwhile
      err = 'close failed';
    }
    if (err) skipped++;
    else closed++;
  }
  await refreshBadge(badgeDeps);
  return ok({ closed, skipped });
}

export async function runViews(
  req: Extract<Request, { type: 'views.list' | 'view.data' | 'view.close' | 'view.keep' }>,
  h: HandlerShared,
): Promise<Response> {
  const { deps } = h;
  switch (req.type) {
    case 'views.list': {
      if (!deps.views) return fail('views unavailable');
      const { views } = await listViews(h, deps.views);
      // #195: the popup is open: refresh the done projects the Finished view lists (it refreshes again when they change).
      if (views.some((v) => isSuggestionsView(v.view))) deps.views.refreshDone?.();
      return ok(views.map((v) => v.summary));
    }
    case 'view.data': {
      if (!deps.views) return fail('views unavailable');
      const v = (await listViews(h, deps.views, req.viewId)).views[0];
      if (!v) return fail('unknown view');
      // #157: done projects come with project sync's state, so the Finished row's Keep is named on first render. A
      // failed read leaves it out (sync off), as the popup did before any answer.
      if (v.data.kind === 'list' && v.data.projects && deps.projectSync) {
        const on = await deps.projectSync.status().then(
          (s) => s.enabled,
          () => false,
        );
        if (on) return ok({ ...v.data, syncOn: true as const });
      }
      return ok(v.data);
    }
    case 'view.close':
    case 'view.keep':
      return deps.views ? runViewAction(req, deps.views, h) : fail('views unavailable');
  }
}
