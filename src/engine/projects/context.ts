// Projects: what a ProjectService is made with (ProjectServiceDeps) and the state its modules share (ProjectContext:
// one per service, passed to every function of engine/projects/).
import type { RecentlyClosed } from '../../core/safety/recently-closed';
import type { Program } from '../../core/lang/types';
import type { Project, ProjectAssignment, ProjectDef } from '../../core/projects/types';
import type { TabSnap } from '../../core/types';
import type { BrowserPort } from '../../platform/browser-port';
import type { PageFacts } from '../page-facts';
import type { RollUpHold } from '../roll-up-hold';
import type { WhyLog } from '../reconciler';
import type { SafetyService } from '../safety';
import type { SourceService } from '../sources';
import { DoneProjects } from '../done-projects';
import { ProjectClock } from '../project-clock';
import type { ProjectStore } from '../project-store';
import type { LiveState } from '../state';
import type { MergeLog } from '../merge-log';

export interface ProjectServiceDeps {
  store: ProjectStore;
  port: Pick<BrowserPort, 'snapshot' | 'createTab' | 'closeTab' | 'ungroup'>;
  getProgram: () => Promise<Program>;
  /** `epicTree` (#324): without it an epic's card searches its member keys only. */
  sources: Pick<SourceService, 'factsFor' | 'issues' | 'linkedFor' | 'jiraSite' | 'githubIssues' | 'jiraHierarchy' | 'queueHierarchy'> & Partial<Pick<SourceService, 'epicTree'>>;
  facts: Pick<PageFacts, 'get'>;
  log: WhyLog;
  recentlyClosed: Pick<RecentlyClosed, 'add'>;
  /** Pinned, locked, form-edited (and audible / exempt) tabs are never closed by closeGroup or closeAndSave. */
  safety: Pick<SafetyService, 'isProtected'>;
  /** The reconciler's LiveState (Reconciler.liveState): sticky membership lives in its RuntimeState. */
  state: () => Promise<LiveState>;
  /**
   * After Close group: offer M1's undo (banner, else notification) for all its entries in the newly focused tab
   * (SafetyService.toastGroup). Default: none (the popup's own toast only).
   */
  toast?: (entryIds: string[], text: string, focused: TabSnap | undefined) => void;
  /** Re-plan after a user action (Reconciler.schedule). */
  schedule?: (reason: string) => void;
  /**
   * After each pass: the open projects and their group titles (the Projects tab's count). The "Add to project"
   * submenu lists more (`menuItems`).
   */
  onProjectsChanged?: (projects: { id: string; title: string }[]) => void;
  /**
   * storage.session (survives worker restarts, cleared on browser restart): the closed-time clock, so browser running
   * time accrues across MV3 worker lifetimes. Without it the clock lives in memory.
   */
  session?: { get(k: string): Promise<unknown>; set(k: string, v: unknown): Promise<void> };
  /** A recipe's display name, for the Project home (`home`). Default (or undefined): the recipe id. */
  recipeName?: (recipeId: string) => Promise<string | undefined>;
  /** Jira epic grouping: the 3 s hold of a new tab whose root is pending (background: one per worker). Default: none. */
  rollUpHold?: RollUpHold;
  /** Jira epic grouping: the merge log (storage.local) each merge is recorded in before it is applied. Default: none. */
  mergeLog?: MergeLog;
  now?: () => number;
}

export interface Resolved {
  program: Program; defs: ProjectDef[]; projects: Project[]; assignments: Map<number, ProjectAssignment>; held: Map<string, number[]>;
  /** Run's heldTabIds: the tab ids stored manual entries hold (tombstoned and archived ones included). */
  heldTabIds: ReadonlySet<number>;
  /**
   * Jira epic grouping: the root `key` walks to in recipe `recipeId`'s roll-up, from the cache as it is (nothing queued,
   * no tab); undefined while unknown or pending, or when the recipe does not roll up (toggle off: absent).
   */
  rootOf?: (recipeId: string, key: string) => string | undefined;
}

/** The state of one ProjectService, shared by the modules of engine/projects/: created once per service. */
export class ProjectContext {
  readonly now: () => number;
  private chain: Promise<unknown> = Promise.resolve();
  readonly clock: ProjectClock;
  /**
   * M4-R21: projectId → the URLs (keyOf, M4-R41) of its member tabs at the previous live pass, each with its Chrome group's
   * title ('' ungrouped). Mirrored to storage.session (LAST_MEMBERS_KEY), so it survives worker restarts.
   */
  lastMembers = new Map<string, Map<string, string>>();
  /** Whether lastMembers was read from storage.session by this worker. */
  membersRead = false;
  /** The tabs the last live pass left waiting for their epic's lookup (ResolveResult.rollUpHeld). */
  rollUpHeld = new Set<number>();
  /** The projects with a tab at the last pass (what onProjectsChanged reports): the submenu lists them (`menuItems`). */
  lastOpen = new Set<string>();
  /** #195: the done projects of the last listing and the kept Done prompts (storage.session). */
  readonly done: DoneProjects;
  /** IDS_STALE_KEY as this worker knows it; undefined until read. */
  idsStale?: boolean;
  /** dropStaleIds swept, but writing IDS_STALE_KEY = false to storage.session failed: the next pass writes it again. */
  idsClearUnwritten = false;

  constructor(readonly deps: ProjectServiceDeps) {
    this.now = deps.now ?? Date.now;
    this.clock = new ProjectClock(deps.session, this.now);
    this.done = new DoneProjects(deps.session);
  }

  /** One at a time: every method reads and writes the store and the sticky map. Never held across the network. */
  serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn);
    this.chain = next.catch(() => {});
    return next;
  }
}

export function log(ctx: ProjectContext, tabId: number, detail: string, ruleId?: string, action = 'project-join'): void {
  ctx.deps.log.add({ tabId, ...(ruleId !== undefined && { ruleId }), action, detail, at: ctx.now() });
}
