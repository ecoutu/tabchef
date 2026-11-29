import type { ImportSource, JiraTokenFields, Request } from './protocol';

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const str = (v: unknown): v is string => typeof v === 'string';
const NO_ARGS = new Set(['config.get', 'config.backups', 'config.status', 'tabs.list', 'dupes.list', 'dupes.closeAll', 'recent.list', 'why.all',
  'safety.resume', 'safety.status', 'recipes.list', 'views.list', 'connections.list', 'connections.github.start', 'connections.github.poll',
  'projects.list', 'projects.groups', 'projects.savedLists', 'projects.export', 'projects.sync.status', 'sources.refresh']);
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

/** Structural check of an untrusted message. */
export function isRequest(m: unknown): m is Request {
  if (typeof m !== 'object' || m === null) return false;
  const x = m as Record<string, unknown>;
  if (!str(x.type)) return false;
  if (NO_ARGS.has(x.type)) return true;
  switch (x.type) {
    case 'config.set': return typeof x.config === 'object' && x.config !== null && (x.baseRev === undefined || str(x.baseRev));
    case 'config.restore': return num(x.at);
    case 'dupes.closeExtras': return str(x.key);
    case 'dupes.resolve': return num(x.newTabId) && num(x.existingTabId) && (x.choice === 'switch' || x.choice === 'keep');
    case 'recent.undo': return str(x.id);
    case 'why.forTab': case 'tab.lock': case 'tab.unlock': case 'tab.focus': return num(x.tabId);
    case 'import.preview': return isImportSource(x.source) && 'data' in x && isCollapse(x.collapse);
    case 'import.apply': return isImportSource(x.source) && 'data' in x && str(x.baseRev) && isCollapse(x.collapse);
    case 'safety.pause': return x.d === '15m' || x.d === '1h' || x.d === 'restart';
    case 'recipes.enable': return str(x.id) && (x.params === undefined || isParams(x.params)) && optRev(x);
    case 'recipes.disable': return str(x.id) && optRev(x);
    case 'recipes.setParams': return str(x.id) && isParams(x.params) && optRev(x);
    case 'preview.change': return typeof x.config === 'object' && x.config !== null && (x.only === undefined || str(x.only));
    case 'explain.tab': return num(x.tabId);
    case 'rules.shadowed': return x.config === undefined || (typeof x.config === 'object' && x.config !== null);
    case 'view.data': return str(x.viewId);
    case 'view.close': return str(x.viewId) && (Array.isArray(x.tabs) ? x.tabs.length > 0 && x.tabs.every(isViewTab) : isViewTab(x));
    case 'view.keep': return str(x.viewId) && isViewTab(x);
    case 'connections.setToken':
      return str(x.token) && ((x.id === 'github' && x.jira === undefined) || (x.id === 'jira' && isJiraFields(x.jira)));
    case 'connections.setSession': return str(x.site);
    case 'connections.test': case 'connections.disconnect': return CONNECTION_IDS.has(x.id as string);
    case 'projects.addTab': return num(x.tabId) && str(x.projectId);
    case 'projects.removeTab': return num(x.tabId);
    case 'projects.openLinked': return str(x.projectId) && str(x.url);
    case 'projects.closeGroup': return str(x.projectId);
    case 'projects.home': return str(x.id);
    case 'projects.create': return str(x.recipeId) && str(x.name) && (x.tabIds === undefined || (Array.isArray(x.tabIds) && x.tabIds.every(num)));
    case 'projects.start': return str(x.recipeId) && str(x.key);
    case 'projects.closeAndSave': case 'projects.reopen': case 'projects.archive': case 'projects.closeAndArchive':
    case 'projects.unarchive': case 'projects.delete': return str(x.projectId);
    case 'projects.setKeep': return str(x.projectId) && typeof x.keep === 'boolean';
    case 'projects.keepDone': return str(x.projectId);
    case 'projects.saveGroup': return num(x.groupId);
    case 'projects.import': return Array.isArray(x.projects) && Array.isArray(x.overwrite) && x.overwrite.every(str)
      && (x.dryRun === undefined || typeof x.dryRun === 'boolean');
    case 'projects.sync.set': return typeof x.enabled === 'boolean';
    case 'projects.sync.dismiss': return num(x.upTo);
    default: return false;
  }
}
