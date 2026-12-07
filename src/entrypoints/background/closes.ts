import { browser } from 'wxt/browser';
import { usesAge } from '../../core/lang/cond';
import { createAskController } from '../../engine/ask';
import { CloseExecutor } from '../../engine/close-executor';
import { DedupeHandler } from '../../engine/dedupe-handler';
import { SafetyService } from '../../engine/safety';
import { AGE_TICK_ALARM, TabAges } from '../../engine/tab-ages';
import type { Core } from './core';
import type { LateServices } from './services';

export type SafetyAndCloses = ReturnType<typeof setupSafetyAndCloses>;

/**
 * The ask controller, dedupe, tab ages, safety and the close executor; then the start-up re-arm of pending closes and
 * the dedupe seed. Services built by a later setup function are read through `late` (late.ts).
 */
export function setupSafetyAndCloses(late: LateServices, core: Core) {
  const {
    port,
    getProgram,
    updateConfig,
    whyLog,
    recentlyClosed,
    session,
    warn,
    permissions,
    pageFacts,
    reconciler,
    anchors,
  } = core;
  const askController = createAskController(port, {
    // scripting / notifications are optional permissions: the namespaces are undefined until granted (the port checks first).
    api: {
      executeScript: async (tabId, file) => {
        await browser.scripting.executeScript({ target: { tabId }, files: [file as never] });
      },
      sendMessage: (tabId, message) => browser.tabs.sendMessage(tabId, message),
      waitForComplete: (tabId, timeoutMs) =>
        new Promise<boolean>((resolve) => {
          const onUpdated = (id: number, info: { status?: string }) => {
            if (id === tabId && info.status === 'complete') done(true);
          };
          function done(ok: boolean) {
            clearTimeout(timer);
            browser.tabs.onUpdated.removeListener(onUpdated);
            resolve(ok);
          }
          const timer = setTimeout(() => done(false), timeoutMs);
          browser.tabs.onUpdated.addListener(onUpdated);
          browser.tabs.get(tabId).then(
            (t) => {
              if (t.status === 'complete') done(true);
            },
            () => done(false),
          );
        }),
      clearNotification: async (id) => {
        await browser.notifications.clear(id);
      },
      listNotificationIds: async () => (browser.notifications ? Object.keys(await browser.notifications.getAll()) : []),
      createNotification: async (id, o) => {
        await browser.notifications.create(id, {
          type: 'basic',
          iconUrl: browser.runtime.getURL('/icon/128.png'),
          requireInteraction: true,
          ...o,
        });
      },
      session,
    },
    bannerFile: 'content-scripts/banner.js',
    getProgram,
    updateConfig,
    recentlyClosed,
    log: whyLog,
    // scheduleBadge is built by setupMessages; this only runs after startup.
    scheduleBadge: () => late.scheduleBadge(),
    isLocked: (id) => late.safety.isLocked(id),
    onClosed: (id, entry, focused) => {
      late.safety.toast(id, entry, focused).catch(warn('undo toast'));
    },
  });
  const dedupe: DedupeHandler = new DedupeHandler(port, getProgram, {
    recentlyClosed,
    log: whyLog,
    ask: askController.ask,
    isPaused: () => late.safety.isPaused(),
    isLocked: (id) => late.safety.isLocked(id),
    isAnchor: (id) => anchors.isAnchor(id),
    // M3: the paused set (rule keys waiting for a permission) is loaded too before any dedupe decision.
    beforeDecide: async () => {
      await Promise.all([late.safety.ready, anchors.ready, permissions.ready]);
    },
    onClosed: (id, entry, focused) => {
      late.safety.toast(id, entry, focused).catch(warn('undo toast'));
    },
    // Cleared on browser restart: a missing marker at worker start opens the startup grace (order-independent).
    session,
  });
  late.dedupe = dedupe;
  // Tab creation times for `age` conditions (R66, M3-R4); a tab created in the startup grace is a lower bound.
  const tabAges = new TabAges({ session, inStartupGrace: (at) => dedupe.inStartupGrace(at), graceReady: dedupe.ready });
  late.tabAges = tabAges;
  // While a Program rule uses age, a 1-minute alarm re-evaluates it (M3-R5): nothing else fires when a tab gets old.
  // A running alarm is left alone, so frequent config changes never postpone its next tick.
  const syncAgeTick = () => {
    (async () => {
      if (!(await getProgram()).rules.some((r) => usesAge(r.rule))) await browser.alarms.clear(AGE_TICK_ALARM);
      else if (!(await browser.alarms.get(AGE_TICK_ALARM)))
        await browser.alarms.create(AGE_TICK_ALARM, { periodInMinutes: 1 });
    })().catch(warn('age alarm sync'));
  };
  late.syncAgeTick = syncAgeTick;
  const safety: SafetyService = new SafetyService(port, {
    recentlyClosed,
    log: whyLog,
    schedule: (r) => reconciler.schedule(r),
    exemptOnce: (id) => dedupe.exemptOnce(id),
    armExemption: (url, windowId) => dedupe.armExemption(url, windowId),
    api: {
      executeScript: async (tabId, file) => {
        await browser.scripting.executeScript({ target: { tabId }, files: [file as never] });
      },
      sendMessage: (tabId, message) => browser.tabs.sendMessage(tabId, message),
      createNotification: async (id, o) => {
        await browser.notifications.create(id, {
          type: 'basic',
          iconUrl: browser.runtime.getURL('/icon/128.png'),
          ...o,
        });
      },
    },
    bannerFile: 'content-scripts/banner.js',
    pageFormEdited: (id) => pageFacts.get(id)?.formEdited === true,
    onResume: () => {
      void late.closeExecutor.rearm();
    },
    // The undo's tab takes the place of the closed tab in its Manual project, by the closed tab's id (#150).
    onUndone: (id, url, closedTabId) => {
      void late.closeExecutor.exempt(id, url);
      if (closedTabId !== undefined)
        late.projects
          .bindUndone(closedTabId, id, url)
          .catch((e: unknown) => console.warn('[tabchef] undo bind failed', e));
    },
    // Undo of a Close group entry revives the project first (M3-R84).
    beforeUndo: (entryId) => late.projects.onUndo(entryId),
  });
  late.safety = safety;
  // Delayed / suggested closes (M2 T9), persisted in storage.session.
  const closeExecutor: CloseExecutor = new CloseExecutor(port, getProgram, {
    safety,
    recentlyClosed,
    log: whyLog,
    facts: pageFacts,
    sources: { factsFor: (id, url) => late.sources.factsFor(id, url) },
    banner: async (tabId) => {
      const t = (await port.snapshot()).tabs.find((x) => x.id === tabId);
      return t ? safety.protectedCloseBanner(t) : false;
    },
    alarms: {
      create: (name, when) => browser.alarms.create(name, { when }),
      clear: (name) => browser.alarms.clear(name),
    },
    session,
    isRulePaused: (key) => permissions.paused().has(key),
    // I1: evidence-based (the executor also requires page facts for the tab); covers() is only for the page-facts hold.
    observesForm: (url) => permissions.coversKnown(url),
    beforeRun: async () => {
      await Promise.all([safety.ready, pageFacts.ready, permissions.ready, anchors.ready]);
    },
    isAnchor: (id) => anchors.isAnchor(id),
  });
  late.closeExecutor = closeExecutor;
  // A restarted worker re-arms its stored pending closes (timers die with the worker; overdue ones fire now).
  void closeExecutor.rearm();
  const candidate = (...a: Parameters<DedupeHandler['onCandidate']>) => {
    dedupe.onCandidate(...a).catch((e: unknown) => console.warn('[tabchef] dedupe failed', e));
  };
  // Tabs already on a new-tab page when this worker starts are still "fresh" (rule: never committed a real URL).
  port.snapshot().then(
    (s) => dedupe.seed(s.tabs),
    (e: unknown) => console.warn('[tabchef] dedupe seed failed', e),
  );

  return { askController, dedupe, tabAges, syncAgeTick, safety, closeExecutor, candidate };
}
