import { setupSafetyAndCloses } from './background/closes';
import { setupConnections } from './background/connections';
import { setupCore } from './background/core';
import { lateBound } from './background/late';
import { setupMessages } from './background/messages';
import { setupMenu, setupProjects } from './background/projects';
import type { LateServices } from './background/services';
import { setupTabEvents } from './background/tab-events';
import { registerWorkerEvents } from './background/worker-events';

// The service worker: build the services group by group, then register the listeners. The order of the calls below is
// the order of construction, of the start-up calls and of listener registration; keep it.
// MV3: every listener is registered synchronously, inside this callback, so a restarted worker receives the event that
// woke it. No setup function awaits anything before it registers its listeners.
export default defineBackground(() => {
  // The services form cycles: a closure that names a service built further down reads it from `late` (late.ts), which
  // throws an error naming the service if that happens before it is built.
  const late = lateBound<LateServices>('background service');
  const core = setupCore(late);
  const closes = setupSafetyAndCloses(late, core);
  const menu = setupMenu({ ...core, ...closes });
  const connections = setupConnections(late, { ...core, ...closes });
  const projects = setupProjects(late, { ...core, ...closes, ...menu, ...connections });
  const services = { ...core, ...closes, ...menu, ...connections, ...projects };
  const tabEvents = setupTabEvents(services);
  setupMessages(late, { ...services, ...tabEvents });
  registerWorkerEvents(services);
});
