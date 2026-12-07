import { browser } from 'wxt/browser';
import { CLOSE_ALARM_PREFIX } from '../../engine/close-executor';
import { ERROR_RETRY_ALARM } from '../../engine/connections/error-retry';
import { onMenuClick } from '../../engine/context-menu';
import { UNDO_NOTIFICATION_PREFIX } from '../../engine/messages/content';
import { SOURCES_ALARM } from '../../engine/sources';
import { AGE_TICK_ALARM } from '../../engine/tab-ages';
import type { SafetyAndCloses } from './closes';
import type { Connections } from './connections';
import type { Core } from './core';
import type { Menu, Projects } from './projects';

/**
 * The alarm, notification, permission, install and context-menu listeners, with the start-up age-alarm, notification
 * and permission syncs between them. Every service they name is built by now, so none is read through `late`.
 */
export function registerWorkerEvents(deps: Core & SafetyAndCloses & Menu & Connections & Projects) {
  const { warn, permissions, reconciler, askController, syncAgeTick, safety, closeExecutor } = deps;
  const {
    refreshMenu,
    refreshActiveMenu,
    connections,
    sources,
    startSourcesAlarm,
    errorRetry,
    projectMenu,
    projects,
    projectSync,
  } = deps;
  const openOptions = async (hash: string) => {
    await browser.tabs.create({ url: `${browser.runtime.getURL('/options.html')}${hash}` });
  };
  // Alarms are routed by name prefix: `close:<tabId>` to the CloseExecutor, `age.tick` re-evaluates age conditions
  // (M3-R5), `sources.refresh` refreshes source data (M3 T11), `sources.retry` retries it after a connection error (#297),
  // the rest (resume) to SafetyService.
  browser.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name.startsWith(CLOSE_ALARM_PREFIX)) void closeExecutor.onAlarm(alarm.name);
    else if (alarm.name === SOURCES_ALARM) sources.refresh('alarm').catch(warn('source refresh'));
    else if (alarm.name === ERROR_RETRY_ALARM) errorRetry.onAlarm(alarm.scheduledTime).catch(warn('connection retry'));
    else if (alarm.name === AGE_TICK_ALARM) {
      reconciler.schedule('age');
      void closeExecutor.evaluateAll();
    } else safety.onAlarm(alarm);
  });
  syncAgeTick();
  // notifications is an optional permission: its events exist only once granted, so (re)register on grant as well.
  let notificationsWired = false;
  const wireNotifications = () => {
    if (notificationsWired || !browser.notifications) return;
    notificationsWired = true;
    const onErr = warn('notification handler');
    browser.notifications.onButtonClicked.addListener((id, i) => {
      if (id.startsWith(UNDO_NOTIFICATION_PREFIX)) safety.undo(id.slice(UNDO_NOTIFICATION_PREFIX.length)).catch(onErr);
      else askController.onNotificationButton(id, i).catch(onErr);
      void browser.notifications.clear(id);
    });
    browser.notifications.onClosed.addListener((id) => {
      askController.onNotificationClosed(id).catch(onErr);
    });
  };
  wireNotifications();
  browser.permissions.onAdded.addListener(wireNotifications);
  // Permission grants / revocations (also from chrome://extensions) and worker start: re-check needs, pause or resume
  // recipes and re-register the watch for the granted origins enabled recipes need. A connection's state depends on
  // its host permissions too (revoked api.github.com → not-configured): every status is re-emitted, so the Connections
  // page re-lists and the capability levels follow. Project sync starts or stops with the bookmarks permission (M4 T14).
  const syncPermissions = () => {
    void permissions.onChanged();
    connections.permissionsChanged().catch(warn('connection status'));
    projectSync.refresh().catch(warn('project sync'));
  };
  browser.permissions.onAdded.addListener(syncPermissions);
  browser.permissions.onRemoved.addListener(syncPermissions);
  syncPermissions();
  browser.runtime.onInstalled.addListener(() => {
    reconciler.schedule('installed');
    projectMenu.install().then(refreshActiveMenu, warn('context menu install')); // every item, with the last known projects
    startSourcesAlarm();
  });
  browser.contextMenus.onClicked.addListener((info, tab) => {
    safety.ready
      .then(() => onMenuClick(info, tab, { openPage: openOptions, safety, refresh: () => refreshMenu(tab), projects }))
      .catch(warn('context menu click'));
  });
}
