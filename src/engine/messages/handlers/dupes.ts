import { tabUrl } from '../../../core/dedupe/find';
import { duplicateSets, refreshBadge } from '../badge';
import type { DupeSet, Request, Response } from '../protocol';
import { ok, type HandlerShared } from './shared';

/** Closes everything but the oldest tab; pinned, locked and anchor tabs are never closed. */
async function closeSet(
  set: DupeSet,
  { deps, now, never }: Pick<HandlerShared, 'deps' | 'now' | 'never'>,
): Promise<number> {
  let closed = 0;
  for (const t of set.tabs.slice(1)) {
    if (never(t)) continue;
    const url = tabUrl(t);
    await deps.port.closeTab(t.id);
    deps.recentlyClosed.add({ url, title: t.title, windowId: t.windowId, tabId: t.id, reason: 'duplicate', at: now() });
    deps.whyLog.add({
      tabId: t.id,
      action: 'dupes-close',
      detail: `Closed duplicate of tab ${set.tabs[0]!.id} from the popup`,
      at: now(),
    });
    closed++;
  }
  return closed;
}

export async function runDupes(
  req: Extract<Request, { type: `dupes.${string}` }>,
  h: HandlerShared,
): Promise<Response> {
  const { deps, badgeDeps, dupesData } = h;

  function sets(): Promise<DupeSet[]> {
    return duplicateSets(deps);
  }

  switch (req.type) {
    case 'dupes.list':
      return ok(await dupesData());
    case 'dupes.closeExtras': {
      await deps.beforeClose?.();
      const set = (await sets()).find((s) => s.key === req.key);
      const n = set ? await closeSet(set, h) : 0;
      await refreshBadge(badgeDeps);
      return ok(n);
    }
    case 'dupes.closeAll': {
      await deps.beforeClose?.();
      let n = 0;
      for (const s of await sets()) n += await closeSet(s, h);
      await refreshBadge(badgeDeps);
      return ok(n);
    }
    case 'dupes.resolve':
      await deps.ask.resolvePending(req.newTabId, req.existingTabId, req.choice);
      await refreshBadge(badgeDeps);
      return ok(null);
  }
}
