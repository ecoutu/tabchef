// Projects: the Saved and Archived lists (M4 T9) and backups (export / import of the stored projects).
import { projectGroupTitle } from '../../core/projects/resolve';
import type { NamedProject, Project, ProjectImportResult, SavedProjectData } from '../../core/projects/types';
import { parseProject } from '../project-store';
import type { ProjectContext } from './context';
import { isArchived, isTomb, listedAs, prTitleOf } from './helpers';
import { resolve } from './resolve';

/**
 * `p` without its device-local state, as a backup file carries it: the live tab id of each manual entry, the closed-time
 * clock and the Close group tombstone with its recently-closed (undo) entries.
 */
function portable(p: Project): Project {
  const q = structuredClone(p);
  delete q.closedAt;
  delete q.closedIds;
  delete q.closedFor;
  for (const m of q.manual) delete m.tabId;
  return q;
}
/** How a backup import names an entry it dropped: its name, else its id, else its 1-based position in the file. */
function dropLabel(x: unknown, i: number): string {
  const o = typeof x === 'object' && x !== null ? (x as Record<string, unknown>) : {};
  return typeof o.name === 'string' ? o.name : typeof o.id === 'string' ? o.id : `#${i + 1}`;
}

/**
 * The Projects page's Saved and Archived sections (M4 T9), newest change first. Saved: kept projects with nothing
 * open (closed by Close and save, or created without tabs), not archived. Archived: every archived project, with the
 * open tabs a rule assigns its key to (`held`).
 */
export function savedLists(ctx: ProjectContext): Promise<{ saved: SavedProjectData[]; archived: SavedProjectData[] }> {
  return ctx.serial(async () => {
    const snap = await ctx.deps.port.snapshot();
    const { defs, assignments, held } = await resolve(ctx, snap);
    const open = new Set([...assignments.values()].map((a) => a.projectId));
    const defOf = new Map(defs.map((d) => [d.recipeId, d]));
    const data = (p: Project): SavedProjectData => {
      const def = defOf.get(p.recipeId);
      return {
        id: p.id,
        key: p.key,
        title: def ? projectGroupTitle(def, p) : (p.name ?? p.key),
        ...(p.summary !== undefined && { summary: p.summary }),
        ...prTitleOf(p),
        ...(p.status && { status: p.status }),
        savedCount: p.saved?.tabs.length ?? 0,
        ...(isArchived(p) && { archivedAt: p.archivedAt }),
        held: held.get(p.id)?.length ?? 0,
        updatedAt: p.updatedAt,
      };
    };
    const stored = (await ctx.deps.store.list()).sort((a, b) => b.updatedAt - a.updatedAt);
    return {
      saved: stored.filter((p) => listedAs(p, open) === 'Saved').map(data),
      archived: stored.filter((p) => listedAs(p, open) === 'Archived').map(data),
    };
  });
}

/**
 * Backups: the kept, archived and saved projects as the exported file carries them (portable), saved tab lists
 * included (an import keeps every project). A temporary one (rule-made, never kept, no list) is left out, and so is
 * one closed by Close group and never kept: a tombstone waiting for its undo or for pruning.
 */
export function exportProjects(ctx: ProjectContext): Promise<Project[]> {
  return ctx.serial(async () =>
    (await ctx.deps.store.list())
      .filter((p) => p.keep || isArchived(p) || (p.saved !== undefined && !isTomb(p)))
      .map(portable),
  );
}

/**
 * Backups: merges a backup's projects into the store (never deletes one). A malformed entry (parseProject) or a second
 * copy of an id is dropped; an id not stored is added, as is one stored only as a Close group tombstone never kept
 * (pruning would remove it); a stored id is overwritten only when it is in `overwrite` (the user confirmed it), else
 * skipped. Every imported project is kept, so one with no open tab shows under Saved (or
 * Archived), and stored portable, with updatedAt now (a user action: project sync takes it over an older copy).
 * `dryRun`: the same result, nothing stored. Stored through ProjectStore.put, so project sync picks it up.
 */
export function importProjects(
  ctx: ProjectContext,
  raw: unknown[],
  o: { overwrite: string[]; dryRun?: boolean },
): Promise<ProjectImportResult> {
  return ctx.serial(async () => {
    const [program, stored] = await Promise.all([ctx.deps.getProgram(), ctx.deps.store.list()]);
    const defOf = new Map((program.projects ?? []).map((d) => [d.recipeId, d]));
    const named = (p: Project): NamedProject => {
      const def = defOf.get(p.recipeId);
      return { id: p.id, title: def ? projectGroupTitle(def, p) : (p.name ?? p.key) };
    };
    const byId = new Map(stored.map((p) => [p.id, p]));
    const overwrite = new Set(o.overwrite);
    const seen = new Set<string>();
    const put: Project[] = [];
    const r: ProjectImportResult = { added: [], overwritten: [], skipped: [], dropped: [] };
    raw.forEach((x, i) => {
      const p = parseProject(x);
      if (!p || seen.has(p.id)) {
        r.dropped.push(dropLabel(x, i));
        return;
      }
      seen.add(p.id);
      const found = byId.get(p.id);
      const local = found && isTomb(found) && !found.keep ? undefined : found;
      if (local && !overwrite.has(p.id)) {
        r.skipped.push(named(local));
        return;
      }
      (local ? r.overwritten : r.added).push(named(local ?? p));
      put.push({ ...portable(p), keep: true, updatedAt: ctx.now() });
    });
    if (!o.dryRun && put.length) {
      await ctx.deps.store.put(...put);
      ctx.deps.schedule?.('project');
    }
    return r;
  });
}
