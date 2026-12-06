import { browser } from 'wxt/browser';
import type { Config } from '../../core/types';
import { RecentlyClosed } from '../../core/safety/recently-closed';
import { WhyLog } from '../../core/safety/why-log';
import { AnchorService } from '../../engine/anchors';
import { afterConfigChange } from '../../engine/close-executor';
import { configRev } from '../../engine/config-rev';
import { LoadHold } from '../../engine/load-hold';
import { adoptReport } from '../../engine/messages/content-handler';
import { PageFacts } from '../../engine/page-facts';
import { PermissionsManager } from '../../engine/permissions';
import { ProgramCache } from '../../engine/program-cache';
import { Reconciler } from '../../engine/reconciler';
import { RollUpHold } from '../../engine/roll-up-hold';
import { createWatchScripting, WATCH_FILE, WATCH_SCRIPT_ID } from '../../engine/watch-registration';
import { ChromePort } from '../../platform/chrome-port';
import { ConfigStore } from '../../storage/config-store';
import type { LateServices } from './services';

export type Core = ReturnType<typeof setupCore>;

/**
 * The config, the compiled Program, the port, permissions, page facts, the reconciler and anchors. Services built by
 * a later setup function are read through `late` (late.ts).
 */
export function setupCore(late: LateServices) {
  const store = new ConfigStore();
  // One compiled Program for every engine consumer (ruling R4); recompiled when the config revision or the
  // PermissionsManager's paused set (recipes / rules waiting for a permission) changes.
  const programs = new ProgramCache(() => store.get(), { paused: () => late.permissions.paused() });
  const getProgram = () => programs.get();
  const updateConfig = async (fn: (c: Config) => Config) => {
    await store.update(fn);
  };
  // Every snapshot carries tab creation times (TabSnap.created, M3-R2). tabAges is built by setupSafetyAndCloses (it
  // needs dedupe), hence `late`.
  const port = new ChromePort(browser, undefined, (s) => late.tabAges.annotate(s));
  const whyLog = new WhyLog();
  const recentlyClosed = new RecentlyClosed();
  // storage.session (cleared on browser restart) as the engine's key-value seam.
  const session = {
    get: async (k: string): Promise<unknown> => (await browser.storage.session.get(k))[k],
    set: (k: string, v: unknown): Promise<void> => browser.storage.session.set({ [k]: v }),
  };
  const warn = (what: string) => (e: unknown) => console.warn(`[tabchef] ${what} failed`, e);
  // The one owner of the watch registration (R5, constraint 8): chrome.scripting is undefined until `scripting` is
  // granted, so the API is looked up per call and every call is a no-op without it.
  const permissions: PermissionsManager = new PermissionsManager(port, getProgram, createWatchScripting(() => {
    const s = browser.scripting;
    if (!s?.registerContentScripts) return undefined;
    return {
      getRegistered: () => s.getRegisteredContentScripts({ ids: [WATCH_SCRIPT_ID] }),
      register: (x) => s.registerContentScripts(x),
      update: (x) => s.updateContentScripts(x),
      unregister: (ids) => s.unregisterContentScripts({ ids }),
      inject: async (tabId) => { await s.executeScript({ target: { tabId }, files: [WATCH_FILE as never] }); },
    };
  }), {
    // Connection states feed the capability levels (M3 T12). Lazy: the manager is built by setupConnections; syncs run
    // after start.
    connections: () => connectionInfo(),
    // M3-R107: a rule whose level kind changed (no pause or resume, so no new Program) looks its sources up now; so does
    // one that newly runs (#192).
    onKindsChanged: (keys) => { late.sources.refresh('manual', keys).catch(warn('source refresh')); },
    onPausedChanged: () => {
      late.reconciler.schedule('permissions');
      late.syncAgeTick(); // a paused or resumed rule may use age
      late.startSourcesAlarm(); // ... or have a source
      void late.closeExecutor.rearm(); // closes kept pending while their recipe waited for a permission
      void late.closeExecutor.evaluateAll(); // the Program changed (R51): a resumed close rule applies to open tabs
    },
  });
  late.permissions = permissions;
  /** Each connection's id, label and state (the manager is read through `late`; only called after start). */
  async function connectionInfo() {
    const [defs, status] = await Promise.all([late.connections.defs(), late.connections.status()]);
    return status.map((st) => ({ id: st.id, label: defs.find((d) => d.id === st.id)?.label ?? st.id, state: st.state }));
  }
  // Page facts from the watch content script (M2 T7), mirrored to storage.session.
  const pageFacts = new PageFacts({
    session,
    onHoldExpired: () => late.reconciler.schedule('pageFacts-hold'),
    // Hold only where the watch is registered: elsewhere no facts will come.
    covers: (url) => permissions.covers(url),
    // A report that beat its document's commit, adopted by that commit: applied like an accepted one (contentDeps).
    onAdopt: (id, r) => { adoptReport(late.contentDeps, id, r); },
  });
  // Tabs still loading are held by the planner until they load (their final title may assign a project), at most LOAD_HOLD_MS.
  const loadHold = new LoadHold({ onExpired: () => late.reconciler.schedule('load-hold') });
  // Jira epic grouping: a new tab whose epic is still being looked up waits where it is, ROLL_UP_HOLD_MS at most, then
  // joins its own key's group (ProjectService.rollUpHeld; started by the projects pass).
  const rollUpHold = new RollUpHold(() => late.reconciler.schedule('rollup-hold'));
  // `safety` is read through `late` by the closures below (it needs the reconciler and dedupe handler, which need it).
  const reconciler: Reconciler = new Reconciler(port, getProgram, {
    log: whyLog,
    isPaused: () => late.safety.isPaused(),
    beforeRun: async () => { await Promise.all([late.safety.ready, pageFacts.ready, permissions.ready, late.sources.ready]); },
    extraLeaveAlone: () => late.safety.lockedTabIds(),
    pageFacts,
    // `projects` is built by setupProjects (it needs the SourceService); only called once a run starts.
    loading: (t) => loadHold.held(t) || late.projects.rollUpHeld(t.id),
    // `sources` is built by setupConnections (it needs the connection manager); only called once a run starts.
    sources: { factsFor: (id, url) => late.sources.factsFor(id, url) },
    anchors: { onGroupCreated: (...a) => late.anchors.onGroupCreated(...a) },
    // Project groups (M3 T15): `projects` is built by setupProjects (it needs the SourceService).
    projects: { targets: (snap) => late.projects.targets(snap), previewTargets: (snap, p) => late.projects.previewTargets(snap, p) },
  });
  late.reconciler = reconciler;
  // Anchor tabs (M2 T11): opened when Tabchef creates a group; their state is the reconciler's RuntimeState.
  const anchors: AnchorService = new AnchorService(port, {
    state: () => reconciler.liveState(),
    armExemption: (url, windowId) => late.dedupe.armExemption(url, windowId),
    log: whyLog,
  });
  late.anchors = anchors;
  store.onChange((c) => {
    reconciler.schedule('config');
    // Enabled recipes changed: their needs, the paused set and the watch origins. Then every open tab is re-evaluated
    // for close rules against the new Program (R51), so a newly enabled close rule applies to tabs already open.
    // Then the badge, which counts the shown views (R60): they depend on the config. scheduleBadge is built by
    // setupMessages.
    void afterConfigChange(() => permissions.onChanged(), late.closeExecutor, () => late.scheduleBadge()).catch(warn('close re-evaluation'));
    late.syncAgeTick(); // built by setupSafetyAndCloses
    late.startSourcesAlarm(); // refreshEvery may have changed (M3-R75); built by setupConnections
    // Tell open extension pages (options) the config changed; "no receiver" rejections are expected.
    Promise.resolve(browser.runtime.sendMessage({ type: 'config.changed', rev: configRev(c) })).catch(() => {});
  });
  // Persist a pending (debounced) config write before the worker is torn down.
  browser.runtime.onSuspend.addListener(() => { store.flush().catch(warn('config flush')); });

  return { store, getProgram, updateConfig, port, whyLog, recentlyClosed, session, warn, permissions, connectionInfo, pageFacts, loadHold, rollUpHold, reconciler, anchors };
}
