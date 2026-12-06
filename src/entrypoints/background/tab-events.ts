import { browser } from 'wxt/browser';
import { createDebounce } from '../../engine/debounce';
import type { SafetyAndCloses } from './closes';
import type { Connections } from './connections';
import type { Core } from './core';
import type { Menu, Projects } from './projects';

export type TabEvents = ReturnType<typeof setupTabEvents>;

/**
 * The tab, navigation, group, window and browser-start listeners, with the two debounces they feed. Every service
 * they name is built by now, so none is read through `late`.
 */
export function setupTabEvents(deps: Core & SafetyAndCloses & Menu & Connections & Projects) {
  const { warn, pageFacts, loadHold, rollUpHold, reconciler, anchors } = deps;
  const { askController, dedupe, tabAges, safety, closeExecutor, candidate } = deps;
  const { refreshMenu, refreshActiveMenu, sources, startSourcesAlarm, projects } = deps;
  const schedule = (reason: string) => () => reconciler.schedule(reason);
  // Tabs and page facts changed: look up what new or navigated tabs need (cache first; at most every few seconds).
  const scheduleSources = createDebounce(() => { sources.refresh('tabs').catch(warn('source refresh')); }, 1000, 5000);
  // A title change re-plans (title conditions and extracts, e.g. a PR title naming its ticket). A same-document
  // navigation (GitHub repo → Pull requests → a PR) changes the URL first and the title later, so the URL's pass saw
  // the old title. Debounced with a max wait: a page whose title ticks still re-plans, without a pass per tick.
  const scheduleTitlePass = createDebounce(() => reconciler.schedule('tab-title'), 1000, 5000);

  // MV3: every listener is registered synchronously at the top level so a restarted worker receives the event.
  browser.tabs.onCreated.addListener((tab) => {
    if (tab.id !== undefined) {
      // A new tab's url is '' until its navigation commits: use the pending URL, so a parked lock reattaches now.
      safety.onTabSeen({ id: tab.id, url: tab.url || tab.pendingUrl || '', windowId: tab.windowId });
      dedupe.recordCreated(tab.id, { discarded: tab.discarded, status: tab.status });
      tabAges.onCreated(tab);
      if (tab.status === 'loading') loadHold.onLoading(tab.id);
      const url = tab.pendingUrl || tab.url;
      if (url) candidate(tab.id, url, 'pending');
    }
    reconciler.schedule('tab-created');
    scheduleSources();
  });
  // onUpdated(url) arrives ~4 ms before onCommitted and both carry the final post-redirect URL: act on whichever is first.
  browser.webNavigation.onCommitted.addListener((d) => {
    if (d.frameId !== 0) return;
    pageFacts.onCommitted(d.tabId, d.url, d.documentId);
    candidate(d.tabId, d.url, 'committed');
    void closeExecutor.onCommitted(d.tabId);
    void closeExecutor.evaluate(d.tabId);
  });
  browser.tabs.onActivated.addListener((info) => {
    void closeExecutor.onActivated(info.tabId);
    browser.tabs.get(info.tabId).then(refreshMenu, warn('menu refresh'));
  });
  browser.tabs.onUpdated.addListener((tabId, info, tab) => {
    if (info.status === 'loading') loadHold.onLoading(tabId);
    if (info.status === 'complete') {
      loadHold.onComplete(tabId);
      reconciler.schedule('tab-loaded'); // the planner held it while it loaded
    }
    // The title an in-page navigation sets after complete ends its hold: re-plan now, not after the title debounce.
    if (info.title !== undefined && loadHold.onTitle(tabId, info.title, tab.url)) reconciler.schedule('tab-titled');
    const dedupeUrl = info.url ?? (info.status === 'loading' ? tab.pendingUrl : undefined);
    if (dedupeUrl) candidate(tabId, dedupeUrl, 'pending');
    // Title-aware dedupe (R18): a candidate awaiting its title re-enters here, outside the serialized chain.
    const titleUrl = tab.pendingUrl || tab.url;
    if (info.title !== undefined && titleUrl) {
      dedupe.onTitleChanged(tabId, titleUrl).catch((e: unknown) => console.warn('[tabchef] dedupe failed', e));
    }
    if (info.title !== undefined) scheduleTitlePass();
    if (info.url !== undefined) {
      safety.onTabSeen({ id: tabId, url: info.url, windowId: tab.windowId });
      void reconciler.onTabUrlChanged(tabId, info.url);
      void closeExecutor.evaluate(tabId); // also same-document navigations, which fire no onCommitted
      if (tab.active) refreshActiveMenu(); // e.g. a new tab (chrome://newtab) navigating to a site
      scheduleSources();
    }
    if (info.groupId !== undefined) void reconciler.onTabGroupChanged(tabId, info.groupId, tab.url);
    if (info.url !== undefined || info.groupId !== undefined || info.pinned !== undefined) {
      reconciler.schedule('tab-updated');
    }
  });
  const movedOrAttached = (reason: string) => () => {
    reconciler.onTabMovedOrAttached();
    reconciler.schedule(reason);
  };
  browser.tabs.onMoved.addListener(movedOrAttached('tab-moved'));
  browser.tabs.onAttached.addListener(movedOrAttached('tab-attached'));
  browser.tabs.onRemoved.addListener((tabId, info) => {
    safety.onTabRemoved(tabId, info.isWindowClosing);
    pageFacts.clear(tabId);
    void closeExecutor.onTabRemoved(tabId);
    dedupe.onRemoved(tabId);
    tabAges.onRemoved(tabId);
    loadHold.onDone(tabId);
    rollUpHold.end(tabId);
    anchors.onTabRemoved(tabId, info.isWindowClosing).catch(warn('anchor cleanup'));
    askController.onTabRemoved(tabId).catch((e: unknown) => console.warn('[tabchef] pending ask cleanup failed', e));
    reconciler.schedule('tab-removed');
  });
  browser.tabs.onReplaced.addListener((added, removed) => {
    pageFacts.clear(removed);
    void closeExecutor.onTabRemoved(removed);
    dedupe.onReplaced(added, removed);
    tabAges.onReplaced(added, removed);
    loadHold.onDone(removed);
    rollUpHold.end(removed);
    anchors.onTabReplaced(added, removed).catch(warn('anchor replace'));
    projects.onReplaced(added, removed).catch(warn('project replace')); // a discarded tab keeps its project (Review Focus #4)
  });
  browser.tabGroups.onUpdated.addListener((g) => {
    anchors.onGroupUpdated(g).catch(warn('anchor group rename')); // a renamed group keeps its anchors
    reconciler.schedule('group-updated');
  });
  browser.tabGroups.onRemoved.addListener((g) => {
    anchors.onGroupRemoved(g).catch(warn('anchor group cleanup')); // the group may be created again with its anchors
    reconciler.schedule('group-removed');
  });
  browser.windows.onCreated.addListener(schedule('window-created'));
  // The menu is global: it follows the active tab of the focused window.
  browser.windows.onFocusChanged.addListener(() => refreshActiveMenu());
  browser.runtime.onStartup.addListener(() => {
    dedupe.noteStartup();
    projects.browserStarted().catch(warn('project tab id check')); // tab ids are from the previous browser session
    reconciler.schedule('startup');
    void closeExecutor.evaluateAll(); // storage.session (pending closes) is empty after a browser start
    startSourcesAlarm();
  });

  return { scheduleSources };
}
