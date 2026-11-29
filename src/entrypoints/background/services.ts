import type { AnchorService } from '../../engine/anchors';
import type { CloseExecutor } from '../../engine/close-executor';
import type { ConnectionManager } from '../../engine/connections/manager';
import type { DedupeHandler } from '../../engine/dedupe-handler';
import type { ContentDeps } from '../../engine/messages/content-handler';
import type { PermissionsManager } from '../../engine/permissions';
import type { ProjectService } from '../../engine/projects';
import type { Reconciler } from '../../engine/reconciler';
import type { SafetyService } from '../../engine/safety';
import type { SourceService } from '../../engine/sources';
import type { TabAges } from '../../engine/tab-ages';

/**
 * What a closure of the worker's wiring may name before it is built (see late.ts). Each field is assigned by the
 * setup function that builds it; the closures that read one run only after `defineBackground`'s callback returned.
 */
export interface LateServices {
  // setupCore (core.ts)
  permissions: PermissionsManager;
  reconciler: Reconciler;
  anchors: AnchorService;
  // setupSafetyAndCloses (closes.ts)
  dedupe: DedupeHandler;
  tabAges: TabAges;
  syncAgeTick: () => void;
  safety: SafetyService;
  closeExecutor: CloseExecutor;
  // setupConnections (connections.ts)
  connections: ConnectionManager;
  sources: SourceService;
  startSourcesAlarm: () => void;
  // setupProjects (projects.ts)
  projects: ProjectService;
  // setupMessages (messages.ts)
  scheduleBadge: () => void;
  contentDeps: ContentDeps;
}
