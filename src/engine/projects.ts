// Projects (M3 T15): the ProjectService (store: project-store.ts, closed-time clock: project-clock.ts), which resolves
// project membership each reconcile pass (T14's pure resolveProjects + projectTargets, planned as PlanContext.overrides,
// M3-R66), persists sticky membership with its rule in RuntimeState.projectTabs, and runs the user's project actions:
// add / remove a tab, open a linked PR, close the project's tabs, (M4 T7) close-and-save, reopen and Keep, and (M4 T9)
// archive, unarchive and delete. Ticket
// status and linked PRs come from the SourceService's public API only (M3-R68); linked PRs are refreshed at most every
// LINKED_REFRESH_MS per project.
// The service is the one entry point; its work is in engine/projects/ (#273): resolve.ts (membership each pass),
// actions.ts and lifecycle.ts (the user's actions), transfer.ts (saved lists, backups), repair.ts (undo, browser
// restart, replaced tabs), cards.ts (what the UI reads) and merges.ts (the epic grouping merge log: Restore). They
// share one ProjectContext (context.ts) per service: its state and the queue every method that reads or writes the
// store runs in.
import type { GroupTarget } from '../core/group/evaluate';
import type { Program } from '../core/lang/types';
import type { MergeSummary } from '../core/projects/merge-log';
import type { DoneProject, Project, ProjectCardData, ProjectHomeData, ProjectImportResult, SavedProjectData } from '../core/projects/types';
import type { GroupColor, Snapshot } from '../core/types';
import * as actions from './projects/actions';
import * as cards from './projects/cards';
import { ProjectContext, type ProjectServiceDeps } from './projects/context';
import * as lifecycle from './projects/lifecycle';
import * as mergeLog from './projects/merges';
import * as repair from './projects/repair';
import * as resolve from './projects/resolve';
import * as transfer from './projects/transfer';

export { PROJECTS_KEY, ProjectStore } from './project-store';
export { CLOSED_CLOCK_KEY, PRUNE_AFTER_MS } from './project-clock';
export { IDS_STALE_KEY, LAST_MEMBERS_KEY, LINKED_REFRESH_MS } from './projects/helpers';
export type { ProjectServiceDeps } from './projects/context';

type Closed = { closed: number; skipped: number; ids: string[] };

export class ProjectService {
  private readonly ctx: ProjectContext;

  constructor(deps: ProjectServiceDeps) {
    this.ctx = new ProjectContext(deps);
  }

  // Membership each pass (projects/resolve.ts).

  /** {@link resolve.targets} */
  targets(snap: Snapshot): Promise<Map<number, GroupTarget | null>> {
    return resolve.targets(this.ctx, snap);
  }

  /** {@link resolve.previewTargets} */
  previewTargets(snap: Snapshot, program: Program): Promise<Map<number, GroupTarget | null>> {
    return resolve.previewTargets(this.ctx, snap, program);
  }

  /**
   * The planner's hold (background `loading`): the last pass left the tab waiting where it is for its epic's lookup,
   * and its 3 s are not over.
   */
  rollUpHeld(tabId: number): boolean {
    return this.ctx.rollUpHeld.has(tabId) && (this.ctx.deps.rollUpHold?.held(tabId) ?? false);
  }

  // Making a project and changing its tabs (projects/actions.ts).

  /** {@link actions.create} */
  create(recipeId: string, name: string, tabIds: number[] = []): Promise<string> {
    return actions.create(this.ctx, recipeId, name, tabIds);
  }

  /** {@link actions.saveGroup} */
  saveGroup(groupId: number): Promise<string> {
    return actions.saveGroup(this.ctx, groupId);
  }

  /** {@link actions.unmanagedGroups} */
  unmanagedGroups(): Promise<{ id: number; title: string; color: GroupColor; tabCount: number }[]> {
    return actions.unmanagedGroups(this.ctx);
  }

  /** {@link actions.start} */
  start(recipeId: string, key: string): Promise<string> {
    return actions.start(this.ctx, recipeId, key);
  }

  /** {@link actions.menuItems} */
  menuItems(): Promise<{ id: string; title: string }[]> {
    return actions.menuItems(this.ctx);
  }

  /** {@link actions.addTab} */
  addTab(tabId: number, projectId: string): Promise<void> {
    return actions.addTab(this.ctx, tabId, projectId);
  }

  /** {@link actions.removeTab} */
  removeTab(tabId: number): Promise<void> {
    return actions.removeTab(this.ctx, tabId);
  }

  /** {@link actions.openLinked} */
  openLinked(projectId: string, url: string): Promise<number> {
    return actions.openLinked(this.ctx, projectId, url);
  }

  // A whole project: close, reopen, Keep, archive, delete, sync (projects/lifecycle.ts).

  /** {@link lifecycle.closeGroup} */
  closeGroup(projectId: string): Promise<Closed> {
    return lifecycle.closeGroup(this.ctx, projectId);
  }

  /** {@link lifecycle.closeAndSave} */
  closeAndSave(projectId: string): Promise<Closed> {
    return lifecycle.closeAndSave(this.ctx, projectId);
  }

  /** {@link lifecycle.reopen} */
  reopen(projectId: string): Promise<{ opened: number; failed?: number; elsewhere?: number }> {
    return lifecycle.reopen(this.ctx, projectId);
  }

  /** {@link lifecycle.syncApply} */
  syncApply<T extends { put: Project[]; remove: string[] }>(
    plan: (stored: Project[], open: Set<string>, unsynced: Set<string>, ownTitle: (p: Project) => string) => T,
  ): Promise<T> {
    return lifecycle.syncApply(this.ctx, plan);
  }

  /** {@link lifecycle.setKeep} */
  setKeep(projectId: string, keep: boolean): Promise<void> {
    return lifecycle.setKeep(this.ctx, projectId, keep);
  }

  /** {@link lifecycle.keepDone} */
  keepDone(projectId: string): Promise<void> {
    return lifecycle.keepDone(this.ctx, projectId);
  }

  /** {@link lifecycle.archive} */
  archive(projectId: string): Promise<void> {
    return lifecycle.archive(this.ctx, projectId);
  }

  /** {@link lifecycle.closeAndArchive} */
  closeAndArchive(projectId: string): Promise<Closed> {
    return lifecycle.closeAndArchive(this.ctx, projectId);
  }

  /** {@link lifecycle.unarchive} */
  unarchive(projectId: string): Promise<void> {
    return lifecycle.unarchive(this.ctx, projectId);
  }

  /** {@link lifecycle.remove} */
  remove(projectId: string): Promise<void> {
    return lifecycle.remove(this.ctx, projectId);
  }

  // Saved lists and backups (projects/transfer.ts).

  /** {@link transfer.savedLists} */
  savedLists(): Promise<{ saved: SavedProjectData[]; archived: SavedProjectData[] }> {
    return transfer.savedLists(this.ctx);
  }

  /** {@link transfer.exportProjects} */
  exportProjects(): Promise<Project[]> {
    return transfer.exportProjects(this.ctx);
  }

  /** {@link transfer.importProjects} */
  importProjects(raw: unknown[], o: { overwrite: string[]; dryRun?: boolean }): Promise<ProjectImportResult> {
    return transfer.importProjects(this.ctx, raw, o);
  }

  // Jira epic grouping: the merge log, Restore and Merge again (projects/merges.ts).

  /** {@link mergeLog.merges} */
  merges(): Promise<MergeSummary[]> {
    return mergeLog.merges(this.ctx);
  }

  /** {@link mergeLog.restoreMerge} */
  restoreMerge(id: string): Promise<void> {
    return mergeLog.restoreMerge(this.ctx, id);
  }

  /** {@link mergeLog.allowMerge} */
  allowMerge(id: string): Promise<void> {
    return mergeLog.allowMerge(this.ctx, id);
  }

  // Undo, browser restart and replaced tabs (projects/repair.ts).

  /** {@link repair.onUndo} */
  onUndo(entryId: string): Promise<void> {
    return repair.onUndo(this.ctx, entryId);
  }

  /** {@link repair.bindUndone} */
  bindUndone(closedTabId: number, tabId: number, url: string): Promise<void> {
    return repair.bindUndone(this.ctx, closedTabId, tabId, url);
  }

  /** {@link repair.browserStarted} */
  browserStarted(): Promise<void> {
    return repair.browserStarted(this.ctx);
  }

  /** {@link repair.onReplaced} */
  onReplaced(added: number, removed: number): Promise<void> {
    return repair.onReplaced(this.ctx, added, removed);
  }

  // What the UI reads (projects/cards.ts).

  /** {@link cards.cards} */
  cards(): Promise<ProjectCardData[]> {
    return cards.cards(this.ctx);
  }

  /** {@link cards.home} */
  home(id: string): Promise<ProjectHomeData | undefined> {
    return cards.home(this.ctx, id);
  }

  /** {@link cards.doneProjects} */
  doneProjects(): Promise<DoneProject[]> {
    return cards.doneProjects(this.ctx);
  }
}
