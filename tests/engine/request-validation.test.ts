import { describe, expect, it } from 'vitest';
import type { Request } from '../../src/engine/messages/protocol';
import { isRequest } from '../../src/engine/messages/validate';

/**
 * One valid message per request type, with its required keys only (no optional ones: the tests drop each key in turn).
 * The mapped type makes `npm run check` fail for a `Request` member without a sample; the tests below fail for a
 * sample `isRequest` refuses, and for a validator that does not check every required key (#277).
 */
const SAMPLES: { [T in Request['type']]: Extract<Request, { type: T }> } = {
  'config.get': { type: 'config.get' },
  'config.set': { type: 'config.set', config: {} },
  'config.backups': { type: 'config.backups' },
  'config.restore': { type: 'config.restore', at: 1 },
  'config.status': { type: 'config.status' },
  'tabs.list': { type: 'tabs.list' },
  'dupes.list': { type: 'dupes.list' },
  'dupes.closeExtras': { type: 'dupes.closeExtras', key: 'k' },
  'dupes.closeAll': { type: 'dupes.closeAll' },
  'dupes.resolve': { type: 'dupes.resolve', newTabId: 1, existingTabId: 2, choice: 'switch' },
  'recent.list': { type: 'recent.list' },
  'recent.undo': { type: 'recent.undo', id: 'e1' },
  'why.forTab': { type: 'why.forTab', tabId: 1 },
  'why.all': { type: 'why.all' },
  'safety.pause': { type: 'safety.pause', d: '15m' },
  'safety.resume': { type: 'safety.resume' },
  'safety.status': { type: 'safety.status' },
  'tab.lock': { type: 'tab.lock', tabId: 1 },
  'tab.unlock': { type: 'tab.unlock', tabId: 1 },
  'tab.focus': { type: 'tab.focus', tabId: 1 },
  'import.preview': { type: 'import.preview', source: 'tab-deduper', data: {} },
  'import.apply': { type: 'import.apply', source: 'tab-deduper', data: {}, baseRev: 'r' },
  'recipes.list': { type: 'recipes.list' },
  'recipes.enable': { type: 'recipes.enable', id: 'merged-prs' },
  'recipes.disable': { type: 'recipes.disable', id: 'merged-prs' },
  'recipes.setParams': { type: 'recipes.setParams', id: 'merged-prs', params: {} },
  'preview.change': { type: 'preview.change', config: {} },
  'explain.tab': { type: 'explain.tab', tabId: 1 },
  'rules.shadowed': { type: 'rules.shadowed' },
  'views.list': { type: 'views.list' },
  'view.data': { type: 'view.data', viewId: 'merged-prs/merged' },
  'view.close': { type: 'view.close', viewId: 'merged-prs/merged', tabId: 1 },
  'view.keep': { type: 'view.keep', viewId: 'merged-prs/merged', tabId: 1 },
  'connections.list': { type: 'connections.list' },
  'connections.github.start': { type: 'connections.github.start' },
  'connections.github.poll': { type: 'connections.github.poll' },
  'connections.setToken': { type: 'connections.setToken', id: 'github', token: 't' },
  'connections.setSession': { type: 'connections.setSession', site: 'example.atlassian.net' },
  'connections.test': { type: 'connections.test', id: 'github' },
  'connections.disconnect': { type: 'connections.disconnect', id: 'github' },
  'projects.list': { type: 'projects.list' },
  'projects.addTab': { type: 'projects.addTab', tabId: 1, projectId: 'p' },
  'projects.removeTab': { type: 'projects.removeTab', tabId: 1 },
  'projects.openLinked': { type: 'projects.openLinked', projectId: 'p', url: 'https://example.com/' },
  'projects.closeGroup': { type: 'projects.closeGroup', projectId: 'p' },
  'projects.home': { type: 'projects.home', id: 'p' },
  'projects.create': { type: 'projects.create', recipeId: 'manual-project', name: 'Trip' },
  'projects.start': { type: 'projects.start', recipeId: 'jira-ticket-title', key: 'ABC-1' },
  'projects.closeAndSave': { type: 'projects.closeAndSave', projectId: 'p' },
  'projects.reopen': { type: 'projects.reopen', projectId: 'p' },
  'projects.setKeep': { type: 'projects.setKeep', projectId: 'p', keep: true },
  'projects.keepDone': { type: 'projects.keepDone', projectId: 'p' },
  'projects.groups': { type: 'projects.groups' },
  'projects.saveGroup': { type: 'projects.saveGroup', groupId: 1 },
  'projects.archive': { type: 'projects.archive', projectId: 'p' },
  'projects.closeAndArchive': { type: 'projects.closeAndArchive', projectId: 'p' },
  'projects.unarchive': { type: 'projects.unarchive', projectId: 'p' },
  'projects.delete': { type: 'projects.delete', projectId: 'p' },
  'projects.savedLists': { type: 'projects.savedLists' },
  'projects.export': { type: 'projects.export' },
  'projects.import': { type: 'projects.import', projects: [], overwrite: [] },
  'projects.merges': { type: 'projects.merges' },
  'projects.restoreMerge': { type: 'projects.restoreMerge', id: '1:jira:S-1' },
  'projects.allowMerge': { type: 'projects.allowMerge', id: '1:jira:S-1' },
  'projects.sync.status': { type: 'projects.sync.status' },
  'projects.sync.set': { type: 'projects.sync.set', enabled: true },
  'projects.sync.dismiss': { type: 'projects.sync.dismiss', upTo: 1 },
  'sources.refresh': { type: 'sources.refresh' },
};

/** The other form of a type that has two: close-all sends `tabs` in place of one `tabId`. */
const MORE_SAMPLES: Request[] = [
  { type: 'view.close', viewId: 'merged-prs/merged', tabs: [{ tabId: 1 }] },
];

describe('isRequest covers every request type (#277)', () => {
  const samples = [...(Object.values(SAMPLES) as Request[]), ...MORE_SAMPLES];
  const label = (s: Request): string => `${s.type}${'tabs' in s ? ' (tabs)' : ''}`;

  it.each(samples.map((s) => [label(s), s] as const))('accepts a valid %s', (_label, sample) => {
    expect(isRequest(sample)).toBe(true);
  });

  // Every key of a sample is required, so the message without any one of them is invalid: a case that checks only
  // some of its fields, or a type with arguments listed as taking none, fails here.
  const pairs = samples.flatMap((s) => Object.keys(s).filter((k) => k !== 'type').map((k) => [label(s), k, s] as const));
  it.each(pairs)('rejects %s without %s', (_label, key, sample) => {
    expect(isRequest(Object.fromEntries(Object.entries(sample).filter(([k]) => k !== key)))).toBe(false);
  });

  it.each(['projects.restoreMerge', 'projects.allowMerge'])('%s takes a string id only', (type) => {
    for (const id of [1, null, {}, ['x']]) expect(isRequest({ type, id })).toBe(false);
  });

  it('rejects an unknown type', () => {
    expect(isRequest({ type: 'no.such.request' })).toBe(false);
  });

  // The validators are a table keyed by type: a type that names a member of Object.prototype is not in it (#293).
  it.each(['constructor', 'toString', 'valueOf', '__proto__'])('rejects the type %s', (type) => {
    expect(isRequest({ type })).toBe(false);
  });
});
