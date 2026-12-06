import type { Config, DedupeSettings, GroupColor, GroupRule, TabSnap } from '../../core/types';
import type { RecentlyClosedItem } from '../../core/safety/recently-closed';
import type { WhyEntry } from '../../core/safety/why-log';
import type { Backup } from '../../storage/config-store';
import type { CollapseSuggestion } from '../../core/lang/collapse';
import type { Recipe, RecipeRef } from '../../core/lang/types';
import type { PreviewResult } from '../../core/lang/preview';
import type { ExplainEntry } from '../../core/lang/explain';
import type { LevelStatus, Needs, NeedStatus } from '../permissions';
import type { PendingAsk } from '../ask';
import type { PauseDuration } from '../safety';
import type { SyncStatus } from '../project-sync';
import type { MergeSummary } from '../../core/projects/merge-log';
import type { Project, ProjectCardData, ProjectHomeData, ProjectImportResult, SavedProjectData } from '../../core/projects/types';
import type { ViewData, ViewSummary } from '../views';
import type { ConnErrorKind, ConnectionDef, ConnectionStatus } from '../../core/connections/types';
// Types only: extension pages import this module, which must never bundle engine/connections (secrets).
import type { DevicePollResult } from '../connections/github-auth';
import type { JiraTokenInput } from '../connections/jira-auth';

// ---- UI <-> engine request API (popup / options / side panel -> background) ----

export type Request =
  | { type: 'config.get' }
  | { type: 'config.set'; config: unknown; baseRev?: string }
  | { type: 'config.backups' }
  | { type: 'config.restore'; at: number }
  | { type: 'config.status' }
  | { type: 'tabs.list' }
  | { type: 'dupes.list' }
  | { type: 'dupes.closeExtras'; key: string }
  | { type: 'dupes.closeAll' }
  | { type: 'dupes.resolve'; newTabId: number; existingTabId: number; choice: 'switch' | 'keep' }
  | { type: 'recent.list' }
  | { type: 'recent.undo'; id: string }
  | { type: 'why.forTab'; tabId: number }
  | { type: 'why.all' }
  | { type: 'safety.pause'; d: PauseDuration }
  | { type: 'safety.resume' }
  | { type: 'safety.status' }
  | { type: 'tab.lock'; tabId: number }
  | { type: 'tab.unlock'; tabId: number }
  | { type: 'tab.focus'; tabId: number }
  /** `collapse`: as import.apply's; the preview's `config` is then the config import.apply would store with it (M1/R68). */
  | { type: 'import.preview'; source: ImportSource; data: unknown; collapse?: number[] }
  /** `collapse`: indices into the preview's `collapse` suggestions to apply (re-derived here from the same input). */
  | { type: 'import.apply'; source: ImportSource; data: unknown; baseRev: string; collapse?: number[] }
  | { type: 'recipes.list' }
  /**
   * R5 flow (Recipes page, T15): requestNeeds first in the click's user gesture, then preview.change, then on Apply
   * recipes.enable. `params`, when given, is stored with `enabled` in the same update; like setParams it REPLACES the
   * whole params object (omitted params fall back to their defaults), so the UI always sends the complete object.
   */
  | { type: 'recipes.enable'; id: string; params?: Record<string, unknown>; baseRev?: string }
  | { type: 'recipes.disable'; id: string; baseRev?: string }
  /** Replaces the recipe's whole params object (not a merge): send every param, not only the changed ones (T8). */
  | { type: 'recipes.setParams'; id: string; params: Record<string, unknown>; baseRev?: string }
  /**
   * What saving `config` would do to the open tabs (M2 T13): the UI sends it before config.set / recipes.enable and
   * shows PreviewDialog when it has effects. `only` (a rule key) tests that one rule against the open tabs ("test
   * against my open tabs", previewRule): the rule turned on and live; its share of the moves saving `config` would
   * make, and the tabs it would close.
   */
  | { type: 'preview.change'; config: unknown; only?: string }
  /** The conflict view (M2 T14): the rules relevant to one open tab, what each won and to whom it lost. Read-only. */
  | { type: 'explain.tab'; tabId: number }
  /** Rules that likely never win (M2 T14, heuristic): of the stored config, or of the draft `config` when given. */
  | { type: 'rules.shadowed'; config?: unknown }
  /** The popup's recipe views (M2 T17) with counts and paused status, in display order. Read-only. */
  | { type: 'views.list' }
  /** One view's rows (`list`) or duplicate sets and pending asks (`duplicates`). Read-only. */
  | { type: 'view.data'; viewId: string }
  /**
   * Closes one row tab of a list view with a close / close-all action (user-initiated: also under dry run, R50).
   * `url`: the row's URL as the popup showed it; refused when the tab has since navigated (R61).
   */
  | { type: 'view.close'; viewId: string; tabId: number; url?: string }
  /**
   * close-all (M3 T13, M3-R76): closes each listed row tab as above; a tab that is never closed (pinned, locked,
   * anchor) or has unsaved form edits (M3-R78), gone, navigated or no longer in the view is skipped and counted.
   * Answers `{closed, skipped}`.
   */
  | { type: 'view.close'; viewId: string; tabs: { tabId: number; url?: string }[] }
  /** Dismisses a Finished suggestion: CloseExecutor.exempt, so the tab is not suggested again at that URL. `url` as above. */
  | { type: 'view.keep'; viewId: string; tabId: number; url?: string }
  // ---- Connections page (M3 T7). No response ever carries a token or the device_code. ----
  /** Every connection (GitHub's built-in def until it is saved) and its status: metadata only. */
  | { type: 'connections.list' }
  /** Starts GitHub's device flow. The page requests def.hosts in the click handler first, then polls on `interval`. */
  | { type: 'connections.github.start' }
  /** One poll of the pending device flow (the open Connections page drives polling). */
  | { type: 'connections.github.poll' }
  /**
   * Validates and stores a token: a GitHub personal access token, or a Jira API token with `jira` (required for Jira:
   * the bare site host, the account email, scoped or classic, and the user-entered expiry in ms).
   */
  | { type: 'connections.setToken'; id: 'github' | 'jira'; token: string; jira?: JiraTokenFields }
  /** Jira session mode for `site` (read-only, the browser's Jira cookies); clears a stored Jira token. */
  | { type: 'connections.setSession'; site: string }
  /** A test call through the ConnectionManager (GitHub: GET /user; Jira: GET /rest/api/3/myself). */
  | { type: 'connections.test'; id: string }
  /** Clears the secrets and runtime status; the def stays, not-configured. */
  | { type: 'connections.disconnect'; id: string }
  // ---- Projects (M3 T15) ----
  /** ProjectCardData[] of the open projects. */
  | { type: 'projects.list' }
  | { type: 'projects.addTab'; tabId: number; projectId: string }
  | { type: 'projects.removeTab'; tabId: number }
  /** `url` must be one of the project's linked PRs; answers `{ tabId }`. */
  | { type: 'projects.openLinked'; projectId: string; url: string }
  /** Answers `{ closed, skipped, ids }`: `ids` are the recently-closed entries (the popup's Undo). */
  | { type: 'projects.closeGroup'; projectId: string }
  /**
   * One project's home page (M4 T4): ProjectHomeData, or null when it is unknown, or closed or without tabs and neither
   * kept nor saved (M4 T7: a kept or saved one with no open tab has no groups and its saved list).
   */
  | { type: 'projects.home'; id: string }
  /** M4 T6: a new named project of an on-request recipe (Manual projects), with these tabs; answers `{ id }`. */
  | { type: 'projects.create'; recipeId: string; name: string; tabIds?: number[] }
  /** M4 T6: starts the project `key` of an on-request recipe; answers `{ id }`. */
  | { type: 'projects.start'; recipeId: string; key: string }
  /** M4 T7: saves the project's tab list, keeps it and closes its tabs (as closeGroup); answers `{ closed, skipped, ids }`. */
  | { type: 'projects.closeAndSave'; projectId: string }
  /** M4 T7: reopens the project's saved tabs (an open one joins instead); answers `{ opened, failed? }`. */
  | { type: 'projects.reopen'; projectId: string }
  /** M4 T7: Keep (never pruned, synced) on or off. */
  | { type: 'projects.setKeep'; projectId: string; keep: boolean }
  /** #195: Keep on a Done prompt (a card's or the Finished tab's): keeps the project and dismisses the prompt in both. */
  | { type: 'projects.keepDone'; projectId: string }
  /** M4 T8: the open groups no project holds, for the dashboard's "Save a group" list. */
  | { type: 'projects.groups' }
  /** M4 T8: saves a Chrome group as a kept Manual project, unchanged (no regroup, retitle or recolor); answers `{ id }`. */
  | { type: 'projects.saveGroup'; groupId: number }
  /** M4 T9: archives a project with nothing open (refused while its tabs are open). */
  | { type: 'projects.archive'; projectId: string }
  /** M4 T9: Close and save, then archive (a Done ticket); answers `{ closed, skipped, ids }` like closeAndSave. */
  | { type: 'projects.closeAndArchive'; projectId: string }
  | { type: 'projects.unarchive'; projectId: string }
  /** M4 T9: deletes a project with nothing open, for good (the UI asks first, M4-R9). */
  | { type: 'projects.delete'; projectId: string }
  /** M4 T9: the Projects page's Saved and Archived sections. */
  | { type: 'projects.savedLists' }
  /** Backups: the stored projects as a backup file carries them (ProjectService.exportProjects). */
  | { type: 'projects.export' }
  /**
   * Backups: merges a backup file's projects (ProjectService.importProjects): adds new ids, overwrites only the stored
   * ids in `overwrite`, never deletes. `dryRun`: what it would do (the import preview).
   */
  | { type: 'projects.import'; projects: unknown[]; overwrite: string[]; dryRun?: boolean }
  /** Jira epic grouping (Backups "Merged projects"): the merge log, newest first. */
  | { type: 'projects.merges' }
  /** Restores the merge `id`: its ticket's project comes back, marked so it is not merged again. Fails 'not found' / 'merged again since' / 'already restored'. */
  | { type: 'projects.restoreMerge'; id: string }
  /** Merge again: clears the restored project's mark (the entry stays restored); the next pass merges it again. */
  | { type: 'projects.allowMerge'; id: string }
  /** M4 T14: whether kept projects sync through bookmarks on this device, and the last sync's time and result. */
  | { type: 'projects.sync.status' }
  /** M4 T14: the per-device sync toggle; turning it on needs the bookmarks permission. Answers the new status. */
  | { type: 'projects.sync.set'; enabled: boolean }
  /** M4-R46/R47: clears the sync notes the page showed, dated `upTo` or earlier (after any running sync). Answers the new status. */
  | { type: 'projects.sync.dismiss'; upTo: number }
  // ---- Sources (M3 T17) ----
  /** The Projects tab opened: SourceService.refresh('popup') (throttled, M3-R83); answers once it is done. */
  | { type: 'sources.refresh' };

/** explain.tab's answer: the tab and its relevant rules in priority order (src/core/lang/explain.ts). */
export interface ExplainView {
  tab: { id: number; title: string; url: string; groupTitle?: string };
  /** The tab has page facts (pageText / selector extracts); without them, rules that need them are "needs page facts". */
  hasPageFacts: boolean;
  rules: ExplainEntry[];
}
/** A shadowed rule (`key`), the earlier rule that catches its tabs (`shadowedBy`) and that rule's name (R19). */
/** `project`: a project rule whose tabs the rule above groups first (they stay out of the project group). */
export interface ShadowedRule { key: string; shadowedBy: string; name: string; project?: true }

/**
 * One recipe as listed to the UI: its ref, header, effective needs (host needs add `scripting`) and their status.
 * `rules` has the same per rule key (`<recipeId>/<ruleId>`) for rules with their own needs (T10): an unmet one is
 * that rule's "Paused: needs access to <host>" (R45) while the recipe itself stays ok.
 */
export interface RecipeListItem {
  id: string; source: RecipeRef['source']; enabled: boolean; params: Record<string, unknown>;
  name: string; description: string; paramDefs: NonNullable<Recipe['params']>; needs: Needs; status: NeedStatus;
  rules: Record<string, { needs: Needs; status: NeedStatus }>;
  /** M3 T12: the recipe's declared capability levels (compiled as if enabled), when it declares any. */
  levels?: LevelStatus[];
}

export type ImportSource = 'auto-group-tabs' | 'tab-deduper';
export interface ImportPreview {
  rules: GroupRule[]; dedupe: Partial<DedupeSettings>; warnings: string[]; changes: string[];
  /** M2 T19: optional "replace N similar rules with 1 templated rule" suggestions; import.apply applies chosen ones. */
  collapse: CollapseSuggestion[];
  /** The config import.apply would store now (with the request's `collapse`): the UI previews it first (M1/R68). */
  config: Config;
}

export type Response<T = unknown> = { ok: true; data: T } | { ok: false; error: string; errors?: string[] };

/** The non-secret half of a Jira setToken (the token travels in `token`). */
export type JiraTokenFields = Omit<JiraTokenInput, 'token'>;

/** Broadcast to extension pages when a connection's status changes (ConnectionManager.onStatusChange). Id only. */
export type ConnectionsChangedMessage = { type: 'connections.changed'; id: string };
export function isConnectionsChangedMessage(m: unknown): m is ConnectionsChangedMessage {
  return typeof m === 'object' && m !== null && (m as Record<string, unknown>).type === 'connections.changed' && typeof (m as Record<string, unknown>).id === 'string';
}

/** Broadcast to extension pages when the stored config changes. */
export type ConfigChangedMessage = { type: 'config.changed'; rev: string };
export function isConfigChangedMessage(m: unknown): m is ConfigChangedMessage {
  return typeof m === 'object' && m !== null && (m as Record<string, unknown>).type === 'config.changed' && typeof (m as Record<string, unknown>).rev === 'string';
}

export interface DupeSet { key: string; tabs: TabSnap[] }
/** A dupe set as listed to the UI: `closable` = extras the close button would actually close. */
export interface DupeSetView extends DupeSet { closable: number }
export interface SafetyStatus { paused: boolean; locked: number[] }
export interface ConfigStatus { syncing: boolean; warning?: string }

export interface ResponseData {
  'config.get': { config: Config; rev: string };
  'config.set': null;
  'config.backups': Backup[];
  'config.restore': null;
  'config.status': ConfigStatus;
  'tabs.list': TabSnap[];
  'dupes.list': { sets: DupeSetView[]; pending: PendingAsk[] };
  'dupes.closeExtras': number;
  'dupes.closeAll': number;
  'dupes.resolve': null;
  'recent.list': RecentlyClosedItem[];
  'recent.undo': null;
  'why.forTab': WhyEntry[];
  'why.all': WhyEntry[];
  'safety.pause': null;
  'safety.resume': null;
  'safety.status': SafetyStatus;
  'tab.lock': null;
  'tab.unlock': null;
  'tab.focus': null;
  'import.preview': ImportPreview;
  'import.apply': { rules: number };
  'recipes.list': { recipes: RecipeListItem[]; rev: string };
  'recipes.enable': null;
  'recipes.disable': null;
  'recipes.setParams': null;
  'preview.change': PreviewResult;
  'explain.tab': ExplainView;
  'rules.shadowed': ShadowedRule[];
  'views.list': ViewSummary[];
  'view.data': ViewData;
  /** null for one tab; `{closed, skipped}` for `tabs` (close-all). */
  'view.close': null | { closed: number; skipped: number };
  'view.keep': null;
  /**
   * `unreadable`: repos of open PR tabs the GitHub connection cannot read (SourceService.unreadableRepos).
   * `missingIssues`: GitHub issue data is missing for lack of the GitHub App's Issues permission (SourceService.missingIssuesPermission).
   */
  'connections.list': { defs: ConnectionDef[]; status: ConnectionStatus[]; unreadable?: { repo: string; error: ConnErrorKind }[]; missingIssues?: true };
  'connections.github.start': { userCode: string; verificationUri: string; expiresAt: number; interval: number };
  'connections.github.poll': DevicePollResult;
  'connections.setToken': ConnectionStatus;
  'connections.setSession': ConnectionStatus;
  /** GitHub: the login; Jira: the display name only (never the email), capped at 100 characters. */
  'connections.test': { login?: string; displayName?: string };
  'connections.disconnect': null;
  'projects.list': ProjectCardData[];
  'projects.addTab': null;
  'projects.removeTab': null;
  'projects.openLinked': { tabId: number };
  'projects.closeGroup': { closed: number; skipped: number; ids: string[] };
  'projects.home': ProjectHomeData | null;
  'projects.create': { id: string };
  'projects.start': { id: string };
  'projects.closeAndSave': { closed: number; skipped: number; ids: string[] };
  'projects.reopen': { opened: number; failed?: number; elsewhere?: number };
  'projects.setKeep': null;
  'projects.keepDone': null;
  'projects.groups': { id: number; title: string; color: GroupColor; tabCount: number }[];
  'projects.saveGroup': { id: string };
  'projects.archive': null;
  'projects.closeAndArchive': { closed: number; skipped: number; ids: string[] };
  'projects.unarchive': null;
  'projects.delete': null;
  'projects.savedLists': { saved: SavedProjectData[]; archived: SavedProjectData[] };
  'projects.export': Project[];
  'projects.import': ProjectImportResult;
  'projects.merges': MergeSummary[];
  'projects.restoreMerge': null;
  'projects.allowMerge': null;
  'projects.sync.status': SyncStatus;
  'projects.sync.set': SyncStatus;
  'projects.sync.dismiss': SyncStatus;
  'sources.refresh': null;
}
export type ResponseFor<R extends Request> = Response<ResponseData[R['type']]>;
