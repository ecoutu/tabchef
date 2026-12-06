import type { Request, Response } from '../protocol';
import type { HandlerDeps } from './deps';
import { fail, MAX_IMPORT_BYTES, ok } from './shared';

export async function runProjects(req: Exclude<Extract<Request, { type: `projects.${string}` }>, { type: `projects.sync.${string}` }>, p: NonNullable<HandlerDeps['projects']>): Promise<Response> {
  switch (req.type) {
    case 'projects.list': return ok(await p.cards());
    case 'projects.addTab': await p.addTab(req.tabId, req.projectId); return ok(null);
    case 'projects.removeTab': await p.removeTab(req.tabId); return ok(null);
    case 'projects.openLinked': return ok({ tabId: await p.openLinked(req.projectId, req.url) });
    case 'projects.closeGroup': return ok(await p.closeGroup(req.projectId));
    case 'projects.home': return ok((await p.home(req.id)) ?? null);
    case 'projects.create': return ok({ id: await p.create(req.recipeId, req.name, req.tabIds) });
    case 'projects.start': return ok({ id: await p.start(req.recipeId, req.key) });
    case 'projects.closeAndSave': return ok(await p.closeAndSave(req.projectId));
    case 'projects.reopen': return ok(await p.reopen(req.projectId));
    case 'projects.setKeep': await p.setKeep(req.projectId, req.keep); return ok(null);
    case 'projects.keepDone': await p.keepDone(req.projectId); return ok(null);
    case 'projects.groups': return ok(await p.unmanagedGroups());
    case 'projects.saveGroup': return ok({ id: await p.saveGroup(req.groupId) });
    case 'projects.archive': await p.archive(req.projectId); return ok(null);
    case 'projects.closeAndArchive': return ok(await p.closeAndArchive(req.projectId));
    case 'projects.unarchive': await p.unarchive(req.projectId); return ok(null);
    case 'projects.delete': await p.remove(req.projectId); return ok(null);
    case 'projects.savedLists': return ok(await p.savedLists());
    case 'projects.export': return ok(await p.exportProjects());
    case 'projects.merges': return ok(await p.merges());
    case 'projects.restoreMerge': await p.restoreMerge(req.id); return ok(null);
    case 'projects.allowMerge': await p.allowMerge(req.id); return ok(null);
    case 'projects.import':
      if ((JSON.stringify(req.projects) ?? '').length > MAX_IMPORT_BYTES) return fail('Import data too large (max 5 MB)');
      return ok(await p.importProjects(req.projects, { overwrite: req.overwrite, dryRun: req.dryRun === true }));
  }
}
