import { browser } from 'wxt/browser';
import { listPendingAsks } from '../../engine/ask';
import { CLOSE_SUGGESTIONS_KEY } from '../../engine/close-executor';
import { createDebounce } from '../../engine/debounce';
import { DONE_PROJECTS_KEY } from '../../engine/done-projects';
import { refreshBadge } from '../../engine/messages/badge';
import { isBannerChoiceMessage, isUndoChoiceMessage } from '../../engine/messages/content';
import { createContentHandler, type ContentDeps } from '../../engine/messages/content-handler';
import { createHandler } from '../../engine/messages/handler';
import { createOnMessage } from '../../engine/messages/router';
import { PROJECTS_KEY } from '../../engine/projects';
import { builtinRecipes } from '../../recipes/load';
import type { SafetyAndCloses } from './closes';
import type { Connections } from './connections';
import type { Core } from './core';
import type { Menu, Projects } from './projects';
import type { LateServices } from './services';
import type { TabEvents } from './tab-events';

/**
 * The toolbar badge, the UI request handler, the watch script's channel and the message listener. It builds the last
 * two entries of `late` (late.ts): `scheduleBadge` and `contentDeps`.
 */
export function setupMessages(
  late: LateServices,
  deps: Core & SafetyAndCloses & Menu & Connections & Projects & TabEvents,
) {
  const {
    store,
    getProgram,
    port,
    whyLog,
    recentlyClosed,
    session,
    warn,
    permissions,
    connectionInfo,
    pageFacts,
    reconciler,
    anchors,
  } = deps;
  const { askController, safety, closeExecutor, refreshActiveMenu } = deps;
  const { connectionRequests, sources } = deps;
  const { refreshProjectMenu, openProjectCount, projects, projectSync, scheduleSources } = deps;
  /**
   * Tab facts for read-only views (popup views, preview, explain): page facts and source data. `url` is the snapshot
   * tab's: SourceService drops data looked up for a previous page, so a just-navigated tab shows no stale pill.
   */
  const tabFacts = (id: number, url?: string) => {
    const page = pageFacts.get(id);
    const source = sources.factsFor(id, url);
    return { ...(page && { page }), ...(source && { source }) };
  };
  const badgeDeps = {
    port,
    // Anchors are never closed by dupes.close* (R11), so they are not counted as closable extras.
    isLocked: (id: number) => safety.isLocked(id) || anchors.isAnchor(id),
    // Effective settings (config dedupe + recipe urlTransforms), so the popup and badge agree with the engine.
    getSettings: async () => (await getProgram()).dedupe,
    // Per-rule dedupe overrides (R25) for duplicate sets, as the engine decides them (M2 T17).
    getProgram,
    // Which views are shown (R58 / R59): the badge counts only those (R60).
    getConfig: () => store.get(),
    // Recipe views (M2 T17): the popup tabs, and the list views' counts in the toolbar badge (R20).
    views: {
      builtins: builtinRecipes(),
      getProgram,
      facts: tabFacts,
      permissions,
      connections: () => connectionInfo(),
      projectCount: () => openProjectCount(),
      // #195: the done projects the Finished view lists, as of the last listing; the popup opening starts a new one.
      doneProjects: () => projects.doneProjects(),
      refreshDone: () => {
        projects.cards().catch(warn('done projects'));
      },
      closes: {
        ready: closeExecutor.ready,
        suggestions: () => closeExecutor.suggestions(),
        exempt: (id: number, url: string) => closeExecutor.exempt(id, url),
      },
    },
    ask: {
      listPending: () => listPendingAsks(session),
      resolvePending: (n: number, e: number, c: 'switch' | 'keep') => askController.resolvePending(n, e, c),
    },
  };
  const scheduleBadge = createDebounce(
    () => {
      refreshBadge(badgeDeps).catch(warn('badge refresh'));
    },
    500,
    2000,
  );
  late.scheduleBadge = scheduleBadge;
  for (const ev of [
    browser.tabs.onCreated,
    browser.tabs.onRemoved,
    browser.tabs.onUpdated,
    browser.tabs.onReplaced,
    browser.tabs.onAttached,
  ]) {
    ev.addListener(scheduleBadge);
  }
  // Finished suggestions and done projects (#195) are counted in the badge: recount when CloseExecutor or ProjectService
  // stores a change to them. A change to the
  // stored projects schedules a project sync (a no-op while it is off) and refreshes the "Add to project" submenu.
  browser.storage.onChanged.addListener((changes, area) => {
    if (area === 'session' && (CLOSE_SUGGESTIONS_KEY in changes || DONE_PROJECTS_KEY in changes)) scheduleBadge();
    if (area === 'local' && PROJECTS_KEY in changes) {
      projectSync.schedule();
      refreshProjectMenu();
    }
  });
  scheduleBadge();
  const handleRequest = createHandler({
    ...badgeDeps,
    runtimeId: browser.runtime.id,
    extensionOrigin: new URL(browser.runtime.getURL('/')).origin,
    store,
    // Lock changes from the popup also update the menu's Lock / Unlock title.
    safety: {
      pause: (d) => safety.pause(d),
      resume: () => safety.resume(),
      isPaused: () => safety.isPaused(),
      isLocked: (id) => safety.isLocked(id),
      lockedTabIds: () => safety.lockedTabIds(),
      undo: (id) => safety.undo(id),
      lock: (id) => {
        safety.lock(id);
        refreshActiveMenu();
      },
      unlock: (id) => {
        safety.unlock(id);
        refreshActiveMenu();
      },
    },
    recentlyClosed,
    whyLog,
    recipes: { builtins: builtinRecipes(), permissions },
    isAnchor: (id) => anchors.isAnchor(id),
    // view.close's fire-time protection (M3-R76 / M3-R78): unsaved form edits, besides pinned / locked / anchor.
    isFormEdited: (id) => safety.isFormEdited(id),
    // M3: dupes.close* / view.close decide on loaded locks, anchors and page facts (form edits), never on empty sets.
    beforeClose: async () => {
      await Promise.all([safety.ready, anchors.ready, pageFacts.ready]);
    },
    // preview.change (M2 T13): read-only views of the engine (Program, planner state, page facts); nothing is applied.
    preview: {
      builtins: builtinRecipes(),
      getProgram,
      planContext: (snap, p) => reconciler.planContext(snap, p),
      projectOverrides: (snap, p) => reconciler.previewOverrides(snap, p),
      facts: tabFacts,
      permissions,
    },
    // connections.* (M3 T7): the shared instances, built by setupConnections (connectionRequests).
    connections: connectionRequests,
    projects,
    projectSync,
    // sources.refresh (M3 T17): the popup's Projects tab refreshes source data (refresh('popup'), throttled).
    sources,
    // explain.tab / rules.shadowed (M2 T14): read-only, like preview.
    explain: {
      builtins: builtinRecipes(),
      facts: tabFacts,
      permissions,
    },
  });
  // Watch content script (ruling R12): its own sender-checked channel, never createHandler.
  const contentDeps: ContentDeps = {
    runtimeId: browser.runtime.id,
    extensionOrigin: new URL(browser.runtime.getURL('/')).origin,
    getProgram,
    pageFacts,
    safety,
    schedule: (r) => reconciler.schedule(r),
    // New page facts can change list views (pageText showInView), hence the badge (R60).
    // New page facts can also be a source's page fallback (M3 T11).
    onFacts: (id) => {
      void closeExecutor.onFacts(id);
      scheduleBadge();
      scheduleSources();
    },
    onCloseChoice: (id, choice) => {
      void closeExecutor.onCloseChoice(id, choice);
    },
  };
  late.contentDeps = contentDeps;
  const handleContent = createContentHandler(contentDeps);
  // UI requests (popup / options), banner choices (content script in the duplicate tab) and the watch script.
  browser.runtime.onMessage.addListener(
    createOnMessage({
      runtimeId: browser.runtime.id,
      handleRequest,
      handleContent,
      handleBanner: (msg, sender) => {
        if (!isBannerChoiceMessage(msg) && !isUndoChoiceMessage(msg)) return false;
        const tabId = sender.tab?.id;
        if (tabId === undefined) return true;
        if (isBannerChoiceMessage(msg)) {
          askController.handleChoice(tabId, msg.existingTabId, msg.choice).catch(warn('banner choice'));
        } else {
          safety.undo(msg.entryId).catch(warn('undo'));
        }
        return true;
      },
    }),
  );
}
