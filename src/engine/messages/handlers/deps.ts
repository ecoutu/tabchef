import type { DedupeSettings, Snapshot } from '../../../core/types';
import type { RecentlyClosed } from '../../../core/safety/recently-closed';
import type { WhyLog } from '../../../core/safety/why-log';
import type { BrowserPort } from '../../../platform/browser-port';
import type { ConfigStore } from '../../../storage/config-store';
import type { Program, Recipe, TabFacts } from '../../../core/lang/types';
import type { PreviewContext } from '../../../core/lang/preview';
import type { PlanContext } from '../../../core/group/plan';
import type { PermissionsManager } from '../../permissions';
import type { PendingAsk } from '../../ask';
import type { SafetyService } from '../../safety';
import type { ProjectService } from '../../projects';
import type { ProjectSync } from '../../project-sync';
import type { SourceService } from '../../sources';
import type { ViewsDeps } from '../../views';
import type { ConnectionManager } from '../../connections/manager';
import type { GitHubDeviceAuth } from '../../connections/github-auth';
import type { SetTokenResult } from '../../connections/token-auth';
import type { JiraTokenInput } from '../../connections/jira-auth';

export interface HandlerDeps {
  runtimeId: string;
  /** e.g. `chrome-extension://<id>` */
  extensionOrigin: string;
  store: Pick<ConfigStore, 'get' | 'set' | 'update' | 'backups' | 'restore' | 'status'>;
  port: BrowserPort;
  /** Effective dedupe settings: the compiled Program's `dedupe` (config + recipe urlTransforms, ruling R4). */
  getSettings: () => Promise<DedupeSettings>;
  /**
   * The Program the engine runs (ProgramCache.get). With it, duplicate sets (dupes.*, the badge, the Duplicates view)
   * honor per-rule dedupe overrides as the engine does (R25, M2 T17); without it only the global settings apply.
   */
  getProgram?: () => Promise<Program>;
  /** views.list / view.* (M2 T17). Without it they fail. The list and data are read-only. */
  views?: ViewsDeps;
  safety: Pick<
    SafetyService,
    'pause' | 'resume' | 'isPaused' | 'lock' | 'unlock' | 'isLocked' | 'lockedTabIds' | 'undo'
  >;
  /** Anchor tabs (M2 T11) are never closed by dupes.close* (R11). Default: none. */
  isAnchor?: (tabId: number) => boolean;
  /**
   * Fire-time protection of view.close beyond pinned / locked / anchor (M3-R78): a tab with unsaved form edits
   * (SafetyService.isFormEdited) is refused (one tab) or skipped (close-all), unless its row is a close suggestion,
   * which asked the user to decide. Audible and exempt tabs are not refused: the user's Close is explicit. Default: none.
   */
  isFormEdited?: (tabId: number) => boolean;
  /**
   * Awaited before dupes.close* and view.close decide which tabs are kept (background: SafetyService and AnchorService
   * ready), so a popup message that wakes the worker never closes a stored-locked tab or an anchor (M3). Default: none.
   */
  beforeClose?: () => Promise<void>;
  recentlyClosed: Pick<RecentlyClosed, 'list' | 'add' | 'ready'>;
  whyLog: Pick<WhyLog, 'all' | 'forTab' | 'add' | 'ready'>;
  ask: {
    listPending: () => Promise<PendingAsk[]>;
    resolvePending: (n: number, e: number, c: 'switch' | 'keep') => Promise<void>;
  };
  /** recipes.* requests: built-in recipe bodies and the PermissionsManager. Without it they fail. */
  recipes?: { builtins: Record<string, Recipe>; permissions: Pick<PermissionsManager, 'check' | 'levels'> };
  /** preview.change (M2 T13). Without it the request fails. Read-only: nothing here may change engine state. */
  preview?: {
    builtins: Record<string, Recipe>;
    /** The Program the engine runs now (ProgramCache.get): the preview's "before". */
    getProgram: () => Promise<Program>;
    /** Reconciler.planContext: copies of the planner's leave-alone tabs, managed titles, group order and dismissed anchors. */
    planContext: (snap: Snapshot, p: Program) => Promise<PreviewContext>;
    /**
     * Reconciler.previewOverrides: the project overrides one side of a preview plans with (M3 T15), so a draft that
     * enables, disables or reorders a project recipe is previewed with its own. Default: the current ones for both.
     */
    projectOverrides?: (snap: Snapshot, p: Program) => Promise<PlanContext['overrides']>;
    /** Per-tab facts the snapshot lacks (page facts, source data); `url` is the snapshot tab's. Default: none. */
    facts?: (tabId: number, url?: string) => Partial<TabFacts>;
    /** Needs that are not granted pause their recipe / rule in the draft, as ProgramCache does. Default: all granted. */
    permissions?: Pick<PermissionsManager, 'check'>;
  };
  /** explain.tab and rules.shadowed (M2 T14). Without it they fail. Read-only: nothing here may change engine state. */
  explain?: {
    builtins: Record<string, Recipe>;
    /** Per-tab facts the snapshot lacks (page facts, source data); `url` is the snapshot tab's. Default: none. */
    facts?: (tabId: number, url?: string) => Partial<TabFacts>;
    /** Needs that are not granted pause their recipe / rule (R45): shown with the reason. Default: all granted. */
    permissions?: Pick<PermissionsManager, 'check'>;
  };
  /** connections.* (M3 T7, the Connections page). Without it they fail. */
  connections?: ConnectionsDeps;
  /** projects.* (M3 T15). Without it they fail. */
  projects?: Pick<
    ProjectService,
    | 'cards'
    | 'addTab'
    | 'removeTab'
    | 'openLinked'
    | 'closeGroup'
    | 'home'
    | 'create'
    | 'start'
    | 'closeAndSave'
    | 'reopen'
    | 'setKeep'
    | 'keepDone'
    | 'saveGroup'
    | 'unmanagedGroups'
    | 'archive'
    | 'closeAndArchive'
    | 'unarchive'
    | 'remove'
    | 'savedLists'
    | 'exportProjects'
    | 'importProjects'
  >;
  /** projects.sync.* (M4 T14). Without it they fail. */
  projectSync?: Pick<ProjectSync, 'status' | 'setEnabled' | 'dismiss'>;
  /** sources.refresh (M3 T17). Without it the request fails. */
  sources?: Pick<SourceService, 'refresh'> &
    Partial<Pick<SourceService, 'unreadableRepos' | 'missingIssuesPermission'>>;
  now?: () => number;
}

/** The background's shared connection instances (one ConnectionManager, SecretStore and GitHubDeviceAuth). */
export interface ConnectionsDeps {
  manager: Pick<ConnectionManager, 'defs' | 'status' | 'fetch' | 'disconnect'>;
  /** `cancel`: Disconnect abandons a pending device flow, so no later poll stores credentials. */
  github: Pick<GitHubDeviceAuth, 'start' | 'poll' | 'cancel'>;
  /** setGitHubToken with the shared manager, secret store, port and fetch. */
  setGitHubToken: (token: string) => Promise<SetTokenResult>;
  /** setJiraToken / setJiraSession with the shared manager, secret store, port, fetch and JiraAuth. */
  setJiraToken: (input: JiraTokenInput) => Promise<SetTokenResult>;
  setJiraSession: (site: string) => Promise<SetTokenResult>;
  /** Every stored token: a last redact pass over every connections.* response (SecretStore.knownSecrets). */
  knownSecrets: () => Promise<string[]>;
}
