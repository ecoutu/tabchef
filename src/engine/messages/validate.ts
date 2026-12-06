import type { ImportSource, JiraTokenFields, Request } from './protocol';

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const str = (v: unknown): v is string => typeof v === 'string';
const optRev = (x: Record<string, unknown>) => x.baseRev === undefined || str(x.baseRev);
const isParams = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The connection ids requests may name: the built-ins (custom connections come later). */
const CONNECTION_IDS = new Set<unknown>(['github', 'jira']);
const isJiraFields = (v: unknown): v is JiraTokenFields => {
  if (typeof v !== 'object' || v === null) return false;
  const j = v as Record<string, unknown>;
  return str(j.site) && str(j.email) && (j.tokenKind === 'scoped' || j.tokenKind === 'classic') && (j.expiresAt === undefined || num(j.expiresAt));
};
const isImportSource = (v: unknown): v is ImportSource => v === 'auto-group-tabs' || v === 'tab-deduper';
const isCollapse = (v: unknown): boolean => v === undefined || (Array.isArray(v) && v.every((i) => Number.isInteger(i) && (i as number) >= 0));

const isViewTab = (t: unknown): boolean => typeof t === 'object' && t !== null && num((t as Record<string, unknown>).tabId)
  && ((t as Record<string, unknown>).url === undefined || str((t as Record<string, unknown>).url));

type Fields = Record<string, unknown>;
const none = (): boolean => true;
const tabId = (x: Fields): boolean => num(x.tabId);
const projectId = (x: Fields): boolean => str(x.projectId);
const connectionId = (x: Fields): boolean => CONNECTION_IDS.has(x.id);
const isObject = (v: unknown): boolean => typeof v === 'object' && v !== null;

/**
 * The check of each request type's fields. The mapped type makes `npm run check` fail for a `Request` member with no
 * entry here, and for an entry whose type does not exist (#293).
 */
const VALIDATORS: { [T in Request['type']]: (x: Fields) => boolean } = {
  'config.get': none,
  'config.set': (x) => isObject(x.config) && optRev(x),
  'config.backups': none,
  'config.restore': (x) => num(x.at),
  'config.status': none,
  'tabs.list': none,
  'dupes.list': none,
  'dupes.closeExtras': (x) => str(x.key),
  'dupes.closeAll': none,
  'dupes.resolve': (x) => num(x.newTabId) && num(x.existingTabId) && (x.choice === 'switch' || x.choice === 'keep'),
  'recent.list': none,
  'recent.undo': (x) => str(x.id),
  'why.forTab': tabId,
  'why.all': none,
  'safety.pause': (x) => x.d === '15m' || x.d === '1h' || x.d === 'restart',
  'safety.resume': none,
  'safety.status': none,
  'tab.lock': tabId,
  'tab.unlock': tabId,
  'tab.focus': tabId,
  'import.preview': (x) => isImportSource(x.source) && 'data' in x && isCollapse(x.collapse),
  'import.apply': (x) => isImportSource(x.source) && 'data' in x && str(x.baseRev) && isCollapse(x.collapse),
  'recipes.list': none,
  'recipes.enable': (x) => str(x.id) && (x.params === undefined || isParams(x.params)) && optRev(x),
  'recipes.disable': (x) => str(x.id) && optRev(x),
  'recipes.setParams': (x) => str(x.id) && isParams(x.params) && optRev(x),
  'preview.change': (x) => isObject(x.config) && (x.only === undefined || str(x.only)),
  'explain.tab': tabId,
  'rules.shadowed': (x) => x.config === undefined || isObject(x.config),
  'views.list': none,
  'view.data': (x) => str(x.viewId),
  'view.close': (x) => str(x.viewId) && (Array.isArray(x.tabs) ? x.tabs.length > 0 && x.tabs.every(isViewTab) : isViewTab(x)),
  'view.keep': (x) => str(x.viewId) && isViewTab(x),
  'connections.list': none,
  'connections.github.start': none,
  'connections.github.poll': none,
  'connections.setToken': (x) => str(x.token) && ((x.id === 'github' && x.jira === undefined) || (x.id === 'jira' && isJiraFields(x.jira))),
  'connections.setSession': (x) => str(x.site),
  'connections.test': connectionId,
  'connections.disconnect': connectionId,
  'projects.list': none,
  'projects.addTab': (x) => num(x.tabId) && str(x.projectId),
  'projects.removeTab': tabId,
  'projects.openLinked': (x) => str(x.projectId) && str(x.url),
  'projects.closeGroup': projectId,
  'projects.home': (x) => str(x.id),
  'projects.create': (x) => str(x.recipeId) && str(x.name) && (x.tabIds === undefined || (Array.isArray(x.tabIds) && x.tabIds.every(num))),
  'projects.start': (x) => str(x.recipeId) && str(x.key),
  'projects.closeAndSave': projectId,
  'projects.reopen': projectId,
  'projects.setKeep': (x) => str(x.projectId) && typeof x.keep === 'boolean',
  'projects.keepDone': projectId,
  'projects.groups': none,
  'projects.saveGroup': (x) => num(x.groupId),
  'projects.archive': projectId,
  'projects.closeAndArchive': projectId,
  'projects.unarchive': projectId,
  'projects.delete': projectId,
  'projects.savedLists': none,
  'projects.export': none,
  'projects.import': (x) => Array.isArray(x.projects) && Array.isArray(x.overwrite) && x.overwrite.every(str)
    && (x.dryRun === undefined || typeof x.dryRun === 'boolean'),
  'projects.merges': none,
  'projects.restoreMerge': (x) => str(x.id),
  'projects.allowMerge': (x) => str(x.id),
  'projects.sync.status': none,
  'projects.sync.set': (x) => typeof x.enabled === 'boolean',
  'projects.sync.dismiss': (x) => num(x.upTo),
  'sources.refresh': none,
};

/** Structural check of an untrusted message. */
export function isRequest(m: unknown): m is Request {
  if (typeof m !== 'object' || m === null) return false;
  const x = m as Fields;
  // Own entries only: a type such as 'constructor' names a member of Object.prototype, not a request.
  return str(x.type) && Object.hasOwn(VALIDATORS, x.type) && VALIDATORS[x.type as Request['type']](x);
}
