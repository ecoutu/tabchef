import { browser } from 'wxt/browser';
import { createProjectMenu, refreshMenus, type MenuApi, type MenuTab } from '../../engine/context-menu';
import { ProjectSync } from '../../engine/project-sync';
import { ProjectService, ProjectStore } from '../../engine/projects';
import { MergeLog } from '../../engine/merge-log';
import { ChromeBookmarkPort } from '../../platform/chrome-port';
import { builtinRecipes } from '../../recipes/load';
import type { SafetyAndCloses } from './closes';
import type { Connections } from './connections';
import type { Core } from './core';
import type { LateServices } from './services';

export type Menu = ReturnType<typeof setupMenu>;
export type Projects = ReturnType<typeof setupProjects>;

// Context menu (M2 T16): items are created on onInstalled, and re-created at a worker start that finds one missing
// (ProjectMenu.repair, in setupProjects); title / enabled follow the active tab and its lock.
export function setupMenu(deps: Core & SafetyAndCloses) {
  const { warn, safety } = deps;
  /** Runs a contextMenus call in its callback form: resolves, or rejects with runtime.lastError (a missing item). */
  const menuCall = (call: (cb: () => void) => void) => new Promise<void>((resolve, reject) => {
    call(() => { const e = browser.runtime.lastError; if (e) reject(new Error(e.message)); else resolve(); });
  });
  const menuApi: MenuApi = {
    // Callbacks, not promises: before Chrome 123 (the manifest allows 116) update / remove / removeAll return none,
    // and ProjectMenu.repair's probe needs update to reject for a missing item.
    removeAll: () => menuCall((cb) => browser.contextMenus.removeAll(cb)),
    // Reading runtime.lastError marks it handled; log it (a duplicate id, an unknown parent) instead of dropping it.
    create: (p) => {
      browser.contextMenus.create(p, () => { const e = browser.runtime.lastError; if (e) warn('menu item create')(e); });
    },
    update: (id, p) => menuCall((cb) => browser.contextMenus.update(id, p, cb)),
    remove: (id) => menuCall((cb) => browser.contextMenus.remove(id, cb)),
  };
  const refreshMenu = (tab: MenuTab | undefined) => {
    safety.ready.then(() => refreshMenus(menuApi, tab, (id) => safety.isLocked(id))).catch(warn('menu refresh'));
  };
  const refreshActiveMenu = () => {
    browser.tabs.query({ active: true, lastFocusedWindow: true }).then(([t]) => refreshMenu(t), warn('menu refresh'));
  };
  return { menuApi, refreshMenu, refreshActiveMenu };
}

/**
 * The "Add to project" submenu (and its start-up repair), the ProjectService and project sync. `projects` is read
 * through `late` (late.ts) by the submenu refresh, which is defined before the service is built.
 */
export function setupProjects(late: LateServices, deps: Core & SafetyAndCloses & Menu & Connections) {
  const { store, port, getProgram, whyLog, recentlyClosed, session, warn, pageFacts, reconciler, safety, rollUpHold } = deps;
  const { menuApi, refreshActiveMenu, localArea, sessionArea, sources } = deps;
  // Projects (M3 T15): stored in storage.local `projects` (not synced); sticky membership in the reconciler's state.
  // The "Add to project" submenu lists the Projects page's projects that take tabs (ProjectService.menuItems: open at
  // the last pass, or kept), refreshed after each pass (the open set, config and recipe changes) and on each
  // stored-project change (storage.onChanged, in setupMessages): a project created without tabs or closed and saved
  // changes the store without a pass. ProjectMenu.sync skips an unchanged list, also across worker restarts (kept in
  // storage.session).
  const projectMenu = createProjectMenu(menuApi, { session: sessionArea, warn: (what, e) => warn(what)(e) });
  // A sync or repair that re-creates items leaves them with the default titles and enabled state: refresh them for the
  // active tab. An unchanged list re-creates nothing.
  const refreshProjectMenu = () => {
    late.projects.menuItems().then((ps) => projectMenu.sync(ps)).then((recreated) => { if (recreated) refreshActiveMenu(); }).catch(warn('project menu'));
  };
  // #220/#223: Chrome's stored copy of the menu can lose items. Every worker start probes them, whatever woke it (a tab
  // switch, a Lock click and a popup message run no pass), and re-creates them only if one is missing; a failed
  // rebuild is retried by the next sync. Not refreshProjectMenu: before this worker's first pass, menuItems lists only
  // kept projects.
  projectMenu.repair().then((recreated) => { if (recreated) refreshActiveMenu(); }).catch(warn('context menu repair'));
  /** Open projects as of the last pass: the Projects tab's count. */
  let openProjects = 0;
  const projects: ProjectService = new ProjectService({
    store: new ProjectStore(localArea), port, getProgram, sources, facts: pageFacts, log: whyLog, recentlyClosed, safety, session,
    state: () => reconciler.liveState(),
    schedule: (r) => reconciler.schedule(r),
    rollUpHold,
    // Epic grouping's merges, recorded before they are applied (local only, never synced): storage.local as a key-value area.
    mergeLog: new MergeLog({
      get: async (k) => (await localArea.get(k))[k],
      set: (k, v) => localArea.set({ [k]: v }),
    }),
    onProjectsChanged: (ps) => { openProjects = ps.length; refreshProjectMenu(); },
    toast: (ids, text, focused) => { safety.toastGroup(ids, text, focused).catch(warn('undo toast')); },
    // The Project home names the recipe a project comes from: a built-in's name, else a user recipe body's.
    recipeName: async (id) => {
      const r = (await store.get()).recipes.find((x) => x.id === id);
      return (r?.source === 'builtin' ? builtinRecipes()[id] : r?.body)?.name;
    },
  });
  late.projects = projects;
  // Project sync (M4 T14): kept projects ↔ the Tabchef bookmark folder, while the per-device toggle is on and the
  // optional bookmarks permission granted (refresh: syncPermissions, in registerWorkerEvents). Stored-project changes
  // (storage.onChanged, in setupMessages) and bookmark changes are debounced into one sync.
  const projectSync = new ProjectSync({
    projects, bookmarks: new ChromeBookmarkPort(), local: localArea,
    granted: () => port.hasPermission({ permissions: ['bookmarks'] }),
    warn: warn('project sync'),
  });

  return { projectMenu, refreshProjectMenu, openProjectCount: () => openProjects, projects, projectSync };
}
