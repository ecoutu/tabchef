import type { Snapshot, TabSnap } from '../../core/types';
import { neverCloseReason } from '../../core/safety/never-close';
import type { Recipe } from '../../core/lang/types';
import type { PendingAsk } from '../ask';
import { dupesDataOf, type BadgeDeps } from './badge';
import type { DupeSetView, Request, Response } from './protocol';
import { isExtensionPage, type MessageSender } from './router';
import { isRequest } from './validate';
import { runConfig } from './handlers/config';
import { runConnectionsRequest } from './handlers/connections';
import type { HandlerDeps } from './handlers/deps';
import { runDupes } from './handlers/dupes';
import { runExplain, runShadowed } from './handlers/explain';
import { runImportRequest } from './handlers/import';
import { runPreview } from './handlers/preview';
import { runProjects } from './handlers/projects';
import { runRecipes } from './handlers/recipes';
import { fail, ok, type HandlerShared } from './handlers/shared';
import { runViews } from './handlers/views';

export function createHandler(deps: HandlerDeps): (req: unknown, sender: MessageSender) => Promise<Response> {
  const now = deps.now ?? Date.now;
  /** Never closed from the popup: locked and anchor tabs (pinned are checked per tab). */
  const kept = (id: number): boolean => deps.safety.isLocked(id) || (deps.isAnchor?.(id) ?? false);
  const never = (t: TabSnap) =>
    neverCloseReason(t, {
      isLocked: (id) => deps.safety.isLocked(id),
      ...(deps.isAnchor && { isAnchor: deps.isAnchor }),
    });
  /** Built-in recipe bodies, when wired: their table names are avoided by import collapse suggestions (T19). */
  const importBuiltins = (): Record<string, Recipe> | undefined =>
    deps.recipes?.builtins ?? deps.preview?.builtins ?? deps.explain?.builtins;

  /** Badge deps for refreshes after an action: kept = locked or anchor, and the stored config (R60). */
  const badgeDeps: BadgeDeps = { ...deps, isLocked: kept, getConfig: () => deps.store.get() };

  function dupesData(of?: Snapshot): Promise<{ sets: DupeSetView[]; pending: PendingAsk[] }> {
    return dupesDataOf(badgeDeps, of);
  }

  /** What the domain handlers (./handlers) share. */
  const h: HandlerShared = { deps, now, never, badgeDeps, dupesData };

  async function run(req: Request): Promise<Response> {
    switch (req.type) {
      case 'connections.list':
      case 'connections.github.start':
      case 'connections.github.poll':
      case 'connections.setToken':
      case 'connections.setSession':
      case 'connections.test':
      case 'connections.disconnect':
        return runConnectionsRequest(req, deps);
      case 'projects.list':
      case 'projects.addTab':
      case 'projects.removeTab':
      case 'projects.openLinked':
      case 'projects.closeGroup':
      case 'projects.home':
      case 'projects.create':
      case 'projects.start':
      case 'projects.closeAndSave':
      case 'projects.reopen':
      case 'projects.setKeep':
      case 'projects.keepDone':
      case 'projects.groups':
      case 'projects.saveGroup':
      case 'projects.archive':
      case 'projects.closeAndArchive':
      case 'projects.unarchive':
      case 'projects.delete':
      case 'projects.savedLists':
      case 'projects.export':
      case 'projects.import':
        return deps.projects ? runProjects(req, deps.projects) : fail('projects unavailable');
      case 'projects.sync.status':
        return deps.projectSync ? ok(await deps.projectSync.status()) : fail('project sync unavailable');
      case 'projects.sync.set':
        return deps.projectSync ? ok(await deps.projectSync.setEnabled(req.enabled)) : fail('project sync unavailable');
      case 'projects.sync.dismiss':
        return deps.projectSync ? ok(await deps.projectSync.dismiss(req.upTo)) : fail('project sync unavailable');
      case 'sources.refresh': {
        if (!deps.sources) return fail('sources unavailable');
        try {
          await deps.sources.refresh('popup');
          return ok(null);
        } catch (e) {
          return fail(e instanceof Error ? e.message : String(e));
        }
      }
      case 'explain.tab':
        return deps.explain ? runExplain(req.tabId, deps.explain, h) : fail('explain unavailable');
      case 'rules.shadowed':
        return deps.explain ? runShadowed(req.config, deps.explain, deps) : fail('explain unavailable');
      case 'preview.change':
        return deps.preview ? runPreview(req, deps.preview, h) : fail('preview unavailable');
      case 'recipes.list':
      case 'recipes.enable':
      case 'recipes.disable':
      case 'recipes.setParams':
        return deps.recipes ? runRecipes(req, deps.recipes, deps) : fail('recipes unavailable');
      case 'config.get':
      case 'config.set':
      case 'config.backups':
      case 'config.restore':
      case 'config.status':
        return runConfig(req, deps);
      case 'import.preview':
      case 'import.apply':
        return runImportRequest(req, deps, importBuiltins);
      case 'tabs.list':
        return ok((await deps.port.snapshot()).tabs);
      case 'dupes.list':
      case 'dupes.closeExtras':
      case 'dupes.closeAll':
      case 'dupes.resolve':
        return runDupes(req, h);
      case 'views.list':
      case 'view.data':
      case 'view.close':
      case 'view.keep':
        return runViews(req, h);
      case 'recent.list':
        await deps.recentlyClosed.ready;
        return ok(deps.recentlyClosed.list());
      case 'recent.undo':
        await deps.safety.undo(req.id);
        return ok(null);
      case 'why.forTab':
        await deps.whyLog.ready;
        return ok(deps.whyLog.forTab(req.tabId));
      case 'why.all':
        await deps.whyLog.ready;
        return ok(deps.whyLog.all());
      case 'safety.pause':
        deps.safety.pause(req.d);
        return ok(null);
      case 'safety.resume':
        deps.safety.resume();
        return ok(null);
      case 'safety.status':
        return ok({ paused: deps.safety.isPaused(), locked: deps.safety.lockedTabIds() });
      case 'tab.lock':
        deps.safety.lock(req.tabId);
        return ok(null);
      case 'tab.unlock':
        deps.safety.unlock(req.tabId);
        return ok(null);
      case 'tab.focus': {
        const t = (await deps.port.snapshot()).tabs.find((x) => x.id === req.tabId);
        if (!t) return fail('tab not found');
        await deps.port.focusTab(t.id, t.windowId);
        return ok(null);
      }
    }
  }

  return async (req, sender) => {
    if (!isExtensionPage(sender, deps)) return fail('forbidden');
    if (!isRequest(req)) return fail('unknown request');
    try {
      return await run(req);
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  };
}
